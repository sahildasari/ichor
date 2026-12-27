/* Recording and replaying a run. See ic_record.h.
 *
 * File format (integers in the byte order of the machine, which is little-endian on every
 * platform the runtime supports):
 *
 *   0   8 bytes   "ICHREC1\n"
 *   8   u64       bytes in use, this header included
 *   16  32 bytes  identifies the program's source, padded with zeros
 *   48  16 bytes  the key of the hash function, which differs from run to run
 *   64  events
 *
 * An event is a tag byte and its fields. Numbers are LEB128, a string is its length and its
 * bytes, a yes/no is one byte:
 *
 *   I yes [line]              Console.read_line
 *   A count args..            Env.args
 *   G name yes [value]        Env.get
 *   T ms                      Clock.now_ms
 *   S 32 bytes                the seed, at the first use of Random
 *   E|F|K path yes            Fs.exists, Fs.is_dir, Fs.is_link
 *   R path yes text           Fs.read     (text: the contents, or the reason of the failure)
 *   W P D path yes [reason]   Fs.write, Fs.append, Fs.remove
 *   L path yes count names..  Fs.list     (or the reason)
 *   N what yes status count texts..  Net   (or the reason; what: the method, a space, the address)
 *
 * A run with tasks has more events: see "the order of tasks" below.
 *
 * The file is mapped into memory while recording. What a program stored there reaches the file
 * however the process ends, `kill -9` included, and costs no system call. The length in the
 * header is updated after each complete event, so a reader never sees half of one.
 */
#define _GNU_SOURCE
#include "ic_record.h"
#include "ic_map.h"
#include "ic_order.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#define IC_REC_MAGIC "ICHREC1\n"
#define IC_REC_HEADER 64u
#define IC_REC_KEY 48u
#define IC_REC_ID 32u
#define IC_REC_MIN (1u << 20)
#define IC_REC_DIVERGED 71

enum { IC_REC_OFF, IC_REC_ON, IC_REC_REPLAY };
#ifdef IC_RECORDABLE
static _Atomic int ic_rec_mode = IC_REC_OFF; /* tasks read it */
#define ic_rec_set_mode(m) (ic_rec_mode = (m))
#else
/* An ordinary program: the mode is a constant, and the compiler drops all of the recorder. */
#define ic_rec_mode IC_REC_OFF
#define ic_rec_set_mode(m) ((void)(m))
#endif
static const char *ic_rec_path = "";
static int ic_rec_fd = -1;

/* What every event changes, on a cache line of its own. Next to `ic_rec_mode`, which all tasks read all the
 * time, it would slow each of them down. */
static struct {
  _Alignas(64) uint8_t *map;
  uint64_t cap;
  uint64_t at;           /* recording: end of the event being written; replay: position */
  uint64_t end;          /* replay: bytes in use */
  uint64_t events;
  uint32_t task;         /* whose events are being written or read */
  _Atomic uint32_t lock; /* the order lock: 0 free, 1 taken, 2 taken and somebody sleeps */
} ic_rec;

bool ic_replaying(void) { return ic_rec_mode == IC_REC_REPLAY; }

/* The process is ending although tasks still run (ic_order_last), or the replay was stopped: from here on
 * the mode stays as it is, so that no task takes the program for one that is not recorded. */
static _Atomic bool ic_rec_over = false;

static void ic_rec_my_turn(void);
static void ic_rec_say_task(void);
static void ic_rec_overflows(uint8_t tag);

/* ------------------------------------------------------------------ writing */

static void ic_rec_commit(void) {
  /* the event's bytes are stored before the length that includes them */
  __atomic_store_n((uint64_t *)(void *)(ic_rec.map + 8), ic_rec.at, __ATOMIC_RELEASE);
}

void ic_record_finish(void) {
  if (ic_rec_mode != IC_REC_ON) return;
  if (!ic_rec_over) ic_rec_set_mode(IC_REC_OFF);
  uint64_t used;
  memcpy(&used, ic_rec.map + 8, sizeof used);
  if (ftruncate(ic_rec_fd, (off_t)used) != 0) {
    /* the file keeps its unused tail; readers go by the length in the header */
  }
}

/* Reserves the space now: running out of disk is an error here, not a fault later. */
static int ic_rec_resize(uint64_t cap) {
#ifdef __APPLE__
  if (ftruncate(ic_rec_fd, (off_t)cap) != 0) return errno;
#else
  int e = posix_fallocate(ic_rec_fd, 0, (off_t)cap);
  if (e != 0) return e;
#endif
  void *map = mmap(NULL, (size_t)cap, PROT_READ | PROT_WRITE, MAP_SHARED, ic_rec_fd, 0);
  if (map == MAP_FAILED) return errno;
  if (ic_rec.map != NULL) munmap(ic_rec.map, (size_t)ic_rec.cap);
  ic_rec.map = map;
  ic_rec.cap = cap;
  return 0;
}

static void ic_rec_bytes(const void *p, uint64_t n) {
  if (ic_rec_mode != IC_REC_ON) return;
  if (n > ic_rec.cap - ic_rec.at) {
    uint64_t cap = ic_rec.cap;
    while (cap < UINT64_MAX / 4 && n > cap - ic_rec.at) cap *= 2;
    int e = ic_rec_resize(cap);
    if (e != 0) {
      /* the program matters more than its recording: go on without it */
      ic_record_finish();
      fflush(stdout);
      fprintf(stderr, "warning: the recording `%s` ends early: %s\n", ic_rec_path, strerror(e));
      return;
    }
  }
  if (n) memcpy(ic_rec.map + ic_rec.at, p, (size_t)n);
  ic_rec.at += n;
}

static void ic_rec_byte(uint8_t b) { ic_rec_bytes(&b, 1); }

static void ic_rec_num(uint64_t v) {
  uint8_t b[10];
  unsigned n = 0;
  do {
    b[n] = (uint8_t)((v & 0x7f) | (v > 0x7f ? 0x80 : 0));
    v >>= 7;
    n++;
  } while (v);
  ic_rec_bytes(b, n);
}

static void ic_rec_str(ic_str s) {
  ic_rec_num(s.len);
  ic_rec_bytes(s.ptr, s.len);
}

static void ic_rec_strs(ic_list l) {
  ic_rec_num(l.len);
  for (uint64_t i = 0; i < l.len; i++) ic_rec_str(((const ic_str *)(const void *)l.ptr)[i]);
}

static void ic_rec_done(void) {
  if (ic_rec_mode == IC_REC_ON) ic_rec_commit();
}

/* ------------------------------------------------------------------ reading */

static _Noreturn void ic_rec_stop(void) {
  fputc('\n', stderr);
  ic_rec_over = true;
  exit(IC_REC_DIVERGED);
}

static _Noreturn void ic_rec_damaged(void) {
  fflush(stdout);
  fprintf(stderr, "replay: the recording `%s` is damaged", ic_rec_path);
  ic_rec_stop();
}

static const uint8_t *ic_rec_take(uint64_t n) {
  if (n > ic_rec.end - ic_rec.at) ic_rec_damaged();
  const uint8_t *p = ic_rec.map + ic_rec.at;
  ic_rec.at += n;
  return p;
}

static uint64_t ic_rec_take_num(void) {
  uint64_t v = 0;
  for (unsigned shift = 0; shift < 64; shift += 7) {
    uint8_t b = *ic_rec_take(1);
    v |= (uint64_t)(b & 0x7f) << shift;
    if (!(b & 0x80)) return v;
  }
  ic_rec_damaged();
}

static bool ic_rec_take_bool(void) { return *ic_rec_take(1) != 0; }

/* A view of a string in the recording. A `str` is always valid UTF-8, whatever is in the file. */
static ic_str ic_rec_view(void) {
  uint64_t n = ic_rec_take_num();
  const uint8_t *p = ic_rec_take(n);
  if (ic_utf8_valid(p, n) != n) ic_rec_damaged();
  return (ic_str){(uint8_t *)(uintptr_t)p, n, 0};
}

static ic_str ic_rec_take_str(void) {
  ic_str v = ic_rec_view(), s = {0, 0, 0};
  if (v.len) ic_str_push_bytes(&s, (const char *)v.ptr, v.len);
  return s;
}

static ic_list ic_rec_take_strs(void) {
  ic_list l = {0, 0, 0};
  for (uint64_t n = ic_rec_take_num(); n > 0; n--) {
    ic_str s = ic_rec_take_str();
    ic_list_push(&l, &s, sizeof s);
  }
  return l;
}

static void ic_rec_take_reason(ic_str *reason) {
  ic_str v = ic_rec_view();
  reason->len = 0;
  if (v.len) ic_str_push_bytes(reason, (const char *)v.ptr, v.len);
}

static const char *ic_rec_name(uint8_t tag) {
  switch (tag) {
    case 'I': return "Console.read_line";
    case 'A': return "Env.args";
    case 'G': return "Env.get";
    case 'T': return "Clock.now_ms";
    case 'S': return "Random.next_u64";
    case 'E': return "Fs.exists";
    case 'F': return "Fs.is_dir";
    case 'K': return "Fs.is_link";
    case 'R': return "Fs.read";
    case 'W': return "Fs.write";
    case 'P': return "Fs.append";
    case 'D': return "Fs.remove";
    case 'L': return "Fs.list";
    case 'N': return "Net.send";
    case 't': return "spawn";
    case 's': return "Channel.send";
    case 'r': return "Channel.recv";
    case 'y': return "Channel.try_recv";
    case 'c': return "Channel.close";
    case 'z': return "a cancelled channel operation";
    case 'o': return "output";
    case 'e': return "the end of an element of `first` or `gather`";
    case 'q': return "cancelled()";
    case 'u': return "Random.next_u64";
    case 'm': return "Mutex.lock";
    case 'h': return "a call of a handler";
    case 'a': return "an operation on an Atomic";
    case 'X': return "the end of the program";
    default: ic_rec_damaged();
  }
}

static bool ic_rec_keyed(uint8_t tag) { return strchr("GEFKRWPDLN", tag) != NULL; }

static void ic_rec_say_call(uint8_t tag, const ic_str *key) {
  if (tag >= 'a' || tag == 'X') fputs(ic_rec_name(tag), stderr); /* an event of a task */
  else if (key == NULL) fprintf(stderr, "%s()", ic_rec_name(tag));
  else fprintf(stderr, "%s(\"%.*s\"%s)", ic_rec_name(tag), (int)(key->len > 200 ? 200 : key->len), (const char *)key->ptr,
               tag == 'W' || tag == 'P' ? ", .." : "");
}

/* The program makes the call `tag` about `key`: is that what the recording has next? */
static void ic_rec_expect(uint8_t tag, const ic_str *key) {
  ic_rec_my_turn();
  ic_rec.events++;
  if (ic_rec.at == ic_rec.end) {
    fflush(stdout);
    fprintf(stderr, "replay: the recording ends here, after %llu calls; the program goes on with ",
            (unsigned long long)(ic_rec.events - 1));
    ic_rec_say_call(tag, key);
    ic_rec_stop();
  }
  uint8_t have = *ic_rec_take(1);
  ic_rec_overflows(have);
  (void)ic_rec_name(have); /* an unknown tag is damage */
  ic_str at = {0, 0, 0};
  if (ic_rec_keyed(have)) at = ic_rec_view();
  if (have == tag && (key == NULL || (at.len == key->len && (at.len == 0 || memcmp(at.ptr, key->ptr, (size_t)at.len) == 0)))) return;
  fflush(stdout);
  fprintf(stderr, "replay: the program no longer does what was recorded\n  call %llu now:      ", (unsigned long long)ic_rec.events);
  ic_rec_say_call(tag, key);
  ic_rec_say_task();
  fprintf(stderr, "\n  in the recording: ");
  ic_rec_say_call(have, ic_rec_keyed(have) ? &at : NULL);
  ic_rec_stop();
}

/* ------------------------------------------------------------------ the order of tasks (ic_order.h)
 *
 * Further events, written only while tasks run. The events after `@` belong to the task it names; `main`
 * is 0, and each `spawn` gives the next number.
 *
 *   @ task                    whose events follow
 *   t                         spawn
 *   s r y c                   Channel.send, recv, try_recv, close
 *   z                         a send or recv that cancellation ended
 *   o                         print, println, eprintln, dbg
 *   e                         an element of `first` ended, or one of `gather` failed
 *   m h                       Mutex.lock, and a call of a handler that tasks share: it is held now
 *   a                         load, store or add of an Atomic
 *   u                         a draw from Random; if it is the first of all, its event is S
 *   q count                   that call of `cancelled()` by this task was the first to answer true
 *   X kind                    the program ended; always the last event
 */
#ifdef IC_RECORDABLE
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>
#ifdef __linux__
#include <linux/futex.h>
#include <sys/syscall.h>
#endif

struct ic_order_task {
  uint32_t number;
  _Atomic uint32_t wakes; /* replay: what the task sleeps on while it waits for its turn */
  bool cancel_seen;       /* `cancelled()` has answered true */
  uint64_t cancel_calls;  /* how often it answered so far */
  uint64_t cancel_at;     /* replay: the call that answers true, 0 if the recording has none */
};

static ic_order_task ic_ord_main;
static _Thread_local ic_order_task *ic_ord_me = &ic_ord_main;
static _Thread_local uint32_t ic_ord_children = 0; /* tasks this one started and has not joined */
/* this thread holds the order lock, or has the turn */
static _Thread_local volatile sig_atomic_t ic_ord_held = 0;
static _Thread_local volatile sig_atomic_t ic_ord_ending = 0;
/* the operation of `ic_order_begin`: what to write at its end, or what the replay found; 0 when that is done */
static _Thread_local char ic_ord_begun = 0;

static uint32_t ic_ord_count = 1;   /* tasks so far */

#define IC_ORD_END UINT32_MAX
static _Atomic uint32_t ic_ord_turn = 0; /* replay: the task the next event belongs to */
static ic_order_task **ic_ord_tasks = NULL; /* replay: by number; changed only by the task with the turn */
static uint32_t ic_ord_tasks_cap = 0;
/* replay, filled before the program starts */
static uint64_t *ic_ord_cancels = NULL; /* by task number: `cancel_at` */
static uint32_t ic_ord_cancels_len = 0;
static bool ic_ord_complete = false; /* the recording has its last event */

/* Not a pthread mutex: a stack overflow has to take the lock inside a signal handler. */
static void ic_ord_sleep(_Atomic uint32_t *word, uint32_t seen) {
#ifdef __linux__
  syscall(SYS_futex, word, FUTEX_WAIT_PRIVATE, seen, NULL, NULL, 0);
#else
  struct timespec ts = {0, 50000};
  if (atomic_load(word) == seen) nanosleep(&ts, NULL);
#endif
}

static void ic_ord_wake(_Atomic uint32_t *word) {
#ifdef __linux__
  syscall(SYS_futex, word, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0);
#else
  (void)word;
#endif
}

static void ic_ord_relax(void) {
#if defined(__x86_64__) || defined(__i386__)
  __builtin_ia32_pause();
#endif
}

static void ic_ord_lock(void) {
  uint32_t c = 0;
  /* No spinning: it makes the lock change hands at nearly every event, which costs far more than it saves. */
  if (!atomic_compare_exchange_strong(&ic_rec.lock, &c, 1)) {
    while (atomic_exchange(&ic_rec.lock, 2) != 0) ic_ord_sleep(&ic_rec.lock, 2);
  }
  ic_ord_held = 1;
}

static void ic_ord_unlock(void) {
  ic_ord_held = 0;
  if (atomic_exchange(&ic_rec.lock, 0) == 2) ic_ord_wake(&ic_rec.lock);
}

static _Noreturn void ic_ord_wait_for_exit(void) {
  for (;;) pause();
}

/* Only one task may report why the replay stops. */
static void ic_ord_stop_once(void) {
  static atomic_flag reported = ATOMIC_FLAG_INIT;
  if (atomic_flag_test_and_set(&reported)) ic_ord_wait_for_exit();
  fflush(stdout);
}

#ifdef IC_ORDER_TEST
/* tests/replay.mjs: ICHOR_ORDER_PAUSES=N pauses at random around events, by the seed N;
 * ICHOR_ORDER_SKIP=TAGS neither records these events nor waits for them. */
static void ic_ord_pause(void) {
  static _Thread_local uint64_t x = 0;
  if (x == 0) {
    const char *seed = getenv("ICHOR_ORDER_PAUSES");
    x = seed == NULL ? 1 : (strtoull(seed, NULL, 10) * 1000003u + ic_ord_me->number + 1) * 0x9e3779b97f4a7c15u | 2;
  }
  if (x == 1) return;
  x ^= x << 13;
  x ^= x >> 7;
  x ^= x << 17;
  if (x == 1) x = 3;
  if (x % 8 == 0) sched_yield();
  if (x % 61 == 0) {
    struct timespec ts = {0, (long)((x >> 32) % 200000)};
    nanosleep(&ts, NULL);
  }
}
static bool ic_ord_skips(char tag) {
  const char *skip = getenv("ICHOR_ORDER_SKIP");
  return skip != NULL && strchr(skip, tag) != NULL;
}
#else
static void ic_ord_pause(void) {}
static bool ic_ord_skips(char tag) { return (void)tag, false; }
#endif

bool ic_order_on(void) { return ic_rec_mode != IC_REC_OFF && (ic_ord_me != &ic_ord_main || ic_ord_children > 0); }
bool ic_order_replaying(void) { return ic_rec_mode == IC_REC_REPLAY && ic_order_on(); }

/* ---- recording */

/* The start of an event. The caller holds the order lock, or no other task exists. */
static void ic_rec_begin(uint8_t tag) {
  if (ic_rec.task != ic_ord_me->number) {
    ic_rec.task = ic_ord_me->number;
    ic_rec_byte('@');
    ic_rec_num(ic_rec.task);
  }
  ic_rec_byte(tag);
}

static void ic_ord_write(char tag) {
  ic_rec_begin((uint8_t)tag);
  ic_rec_done();
}

void ic_order_note(char tag) {
  if (!ic_order_on() || ic_ord_skips(tag)) return;
  ic_ord_pause();
  ic_ord_lock();
  ic_ord_write(tag);
  ic_ord_unlock();
  ic_ord_pause();
}

/* ---- replaying */

/* Finds out whose event is next. The caller has the turn, or no other task exists. */
static void ic_order_settle(void) {
  uint32_t next = IC_ORD_END;
  if (ic_rec.at < ic_rec.end) {
    if (ic_rec.map[ic_rec.at] == '@') {
      ic_rec.at++;
      uint64_t n = ic_rec_take_num();
      if (n >= ic_ord_count || ic_rec.at == ic_rec.end) ic_rec_damaged();
      ic_rec.task = (uint32_t)n;
    }
    next = ic_rec.task;
  }
  ic_order_task **tasks = ic_ord_tasks; /* the next one may be changing them after the store */
  uint32_t count = ic_ord_count;
  ic_order_task *t = next == IC_ORD_END || next == 0 ? &ic_ord_main : tasks[next];
  uint32_t me = ic_ord_me->number;
  if (next == IC_ORD_END) {
    atomic_store(&ic_ord_turn, next); /* final: whoever comes next stops the replay */
    for (uint32_t i = 0; i < count; i++) {
      ic_order_task *u = i == 0 ? &ic_ord_main : tasks[i];
      atomic_fetch_add(&u->wakes, 1);
      ic_ord_wake(&u->wakes);
    }
    return;
  }
  atomic_store(&ic_ord_turn, next);
  if (next != me) {
    atomic_fetch_add(&t->wakes, 1);
    ic_ord_wake(&t->wakes);
  }
}

static _Noreturn void ic_ord_diverged(uint8_t now, uint8_t have) {
  ic_ord_stop_once();
  fprintf(stderr, "replay: the program no longer does what was recorded\n  event %llu now:     ", (unsigned long long)ic_rec.events);
  ic_rec_say_call(now, NULL);
  fprintf(stderr, " in task %u\n  in the recording: ", (unsigned)ic_ord_me->number);
  ic_rec_say_call(have, NULL);
  ic_rec_stop();
}

void ic_order_impossible(const char *what) {
  ic_ord_stop_once();
  fprintf(stderr, "replay: event %llu cannot happen here: %s", (unsigned long long)ic_rec.events, what);
  ic_rec_stop();
}

static _Noreturn void ic_ord_ends_here(void) {
  ic_ord_stop_once();
  fprintf(stderr, "replay: the recording ends here, after %llu events", (unsigned long long)ic_rec.events);
  ic_rec_stop();
}

static void ic_ord_wait_turn(void) {
  uint32_t me = ic_ord_me->number;
  for (int i = 0;; i++) {
    uint32_t seen = atomic_load(&ic_ord_me->wakes);
    uint32_t turn = atomic_load(&ic_ord_turn);
    if (turn == me) break;
    if (turn == IC_ORD_END) ic_ord_ends_here();
    if (i < 200) ic_ord_relax();
    else ic_ord_sleep(&ic_ord_me->wakes, seen);
  }
  ic_ord_held = 1;
}

static void ic_rec_overflows(uint8_t tag) {
  if (tag != 'X' || *ic_rec_take(1) != 'S') return;
  /* the stack ended inside this operation; how much of it the runtime needs differs a little */
  ic_ord_ending = 1;
  ic_rec_over = true;
  ic_stack_overflow_exit();
}

char ic_order_take(const char *tags) {
  if (ic_ord_skips(tags[0])) return tags[0];
  ic_ord_pause();
  if (!ic_order_on()) ic_order_settle(); /* `main` alone, about to start a task */
  ic_ord_wait_turn();
  uint8_t tag = *ic_rec_take(1);
  ic_rec.events++;
  if (tag != 0 && strchr(tags, tag) != NULL) return (char)tag;
  ic_rec_overflows(tag);
  ic_ord_diverged((uint8_t)tags[0], tag);
}

void ic_order_pass(void) {
  if (!ic_ord_held) return; /* left out by a test */
  ic_ord_held = 0;
  ic_order_settle();
  ic_ord_pause();
}

/* ---- both */

ic_order_task *ic_order_spawn(void) {
  if (ic_rec_mode == IC_REC_OFF) return NULL;
  ic_order_task *t = calloc(1, sizeof *t);
  if (t == NULL) ic_panic("out of memory", "runtime");
  if (ic_rec_mode == IC_REC_REPLAY) {
    ic_order_take("t");
    t->number = ic_ord_count;
    if (ic_ord_count >= ic_ord_tasks_cap) {
      ic_ord_tasks_cap = ic_ord_tasks_cap ? ic_ord_tasks_cap * 2 : 64;
      ic_ord_tasks = realloc(ic_ord_tasks, ic_ord_tasks_cap * sizeof *ic_ord_tasks);
      if (ic_ord_tasks == NULL) ic_panic("out of memory", "runtime");
    }
    if (t->number < ic_ord_cancels_len) t->cancel_at = ic_ord_cancels[t->number];
    ic_ord_tasks[ic_ord_count++] = t;
    ic_order_pass();
  } else {
    ic_ord_pause();
    ic_ord_lock();
    t->number = ic_ord_count++;
    ic_ord_write('t');
    ic_ord_unlock();
  }
  ic_ord_children++;
  return t;
}

void ic_order_enter(ic_order_task *t) {
  if (t != NULL) ic_ord_me = t;
}

void ic_order_joined(ic_order_task *t) {
  if (t == NULL) return;
  ic_ord_children--;
  if (ic_rec_mode != IC_REC_REPLAY) free(t); /* a replay looks tasks up by number */
}

/* A stack overflow should happen here, not in the middle of an operation. */
static __attribute__((noinline)) void ic_ord_room(void) {
  volatile char room[16384];
  room[0] = 0;
  room[sizeof room - 1] = 0;
}

void ic_order_ready(void) {
  if (ic_order_on()) ic_ord_room();
}

void ic_order_begin(char tag) {
  if (!ic_order_on() || ic_ord_skips(tag)) return;
  ic_ord_room();
  if (ic_rec_mode == IC_REC_REPLAY) {
    char tags[3] = {tag, tag == 'u' ? 'S' : 0, 0};
    ic_ord_begun = ic_order_take(tags);
  } else {
    ic_ord_pause();
    ic_ord_lock();
    ic_ord_begun = tag;
  }
}

void ic_order_end(void) {
  if (!ic_ord_held) return;
  if (ic_rec_mode == IC_REC_REPLAY) {
    if (ic_ord_begun == 'S') ic_order_impossible("the first use of Random, and it was used before");
    ic_order_pass();
    return;
  }
  if (ic_ord_begun != 0) ic_ord_write(ic_ord_begun);
  ic_ord_unlock();
  ic_ord_pause();
}

/* ---- the calls of the host functions below; their events hold the answer */

/* Recording: the answer is there, now write the event. Nothing else ran under the lock: the call may have taken
 * seconds. A replay does not repeat what the call did, so only the answer has to be right. */
static void ic_rec_call(uint8_t tag) {
  if (ic_order_on()) {
    ic_ord_room();
    ic_ord_pause();
    ic_ord_lock();
  }
  ic_rec_begin(tag);
}

/* The event is written, or its answer has been read. */
static void ic_rec_called(void) {
  if (ic_rec_mode == IC_REC_REPLAY) {
    ic_order_pass();
    return;
  }
  ic_rec_done();
  if (!ic_ord_held) return;
  ic_ord_unlock();
  ic_ord_pause();
}

static void ic_rec_my_turn(void) {
  if (ic_order_on()) {
    ic_ord_room();
    ic_ord_pause();
    ic_ord_wait_turn();
    return;
  }
  ic_order_settle();
  if (ic_rec.at < ic_rec.end && ic_rec.task != 0) {
    uint8_t have = *ic_rec_take(1);
    ic_ord_stop_once();
    fputs("replay: the program no longer does what was recorded\n  the next event belongs to a task that has ended: ", stderr);
    ic_rec_say_call(have, NULL);
    ic_rec_stop();
  }
}

static void ic_rec_say_task(void) {
  if (ic_order_on()) fprintf(stderr, " in task %u", (unsigned)ic_ord_me->number);
}

/* The recording has only the first true, with its number: a task may ask millions of times. A replay knows that
 * number from the start (ic_ord_scan), so the earlier calls answer false without waiting for anybody. */
bool ic_order_cancelled(bool now) {
  ic_order_task *t = ic_ord_me;
  if (!ic_order_on() || t == &ic_ord_main) return now; /* `main` is never cancelled */
  if (t->cancel_seen) return true;
  t->cancel_calls++;
  if (ic_rec_mode == IC_REC_REPLAY) {
    if (t->cancel_calls != t->cancel_at) {
      /* a task may ask forever, and what it waits for was not recorded any more */
      if (!ic_ord_complete && atomic_load(&ic_ord_turn) == IC_ORD_END) ic_ord_ends_here();
      return false;
    }
    ic_order_take("q");
    ic_rec_take_num();
    ic_order_pass();
  } else {
    if (!now) return false;
    if (!ic_ord_skips('q')) {
      ic_ord_pause();
      ic_ord_lock();
      ic_rec_begin('q');
      ic_rec_num(t->cancel_calls);
      ic_rec_done();
      ic_ord_unlock();
      ic_ord_pause();
    }
  }
  t->cancel_seen = true;
  return true;
}

void ic_order_last(char kind) {
  if (ic_rec_mode == IC_REC_OFF || ic_ord_ending) return;
  if (!ic_order_on()) {
    if (ic_ord_count == 1) return;
    if (ic_rec_mode == IC_REC_REPLAY) ic_order_settle(); /* `main` alone, after its tasks */
  }
  ic_ord_ending = 1;
  if (ic_rec_mode == IC_REC_REPLAY) {
    if (!ic_ord_held) {
      ic_ord_wait_turn();
      ic_rec.events++;
      uint8_t tag = *ic_rec_take(1);
      if (tag != 'X' || *ic_rec_take(1) != (uint8_t)kind) ic_ord_diverged('X', tag);
    } else {
      ic_order_impossible("the program ends in the middle of it");
    }
  } else {
    if (!ic_ord_held) ic_ord_lock();
    else memcpy(&ic_rec.at, ic_rec.map + 8, sizeof ic_rec.at); /* the event that was being written did not happen */
    ic_rec.task = IC_ORD_END; /* whether an `@` was lost with it is unknown */
    ic_rec_begin('X');
    ic_rec_byte((uint8_t)kind);
    ic_rec_done();
  }
  ic_rec_over = true; /* and the lock, or the turn, is never given back */
}

/* ---- before a replay: finds the calls of `cancelled()` that answer true, and whether the end is there */

typedef struct { uint64_t at; bool ok; } ic_ord_cursor;

static uint8_t ic_ord_scan_byte(ic_ord_cursor *c) {
  if (c->at >= ic_rec.end) return c->ok = false, 0;
  return ic_rec.map[c->at++];
}

static uint64_t ic_ord_scan_num(ic_ord_cursor *c) {
  uint64_t v = 0;
  for (unsigned shift = 0; shift < 64; shift += 7) {
    uint8_t b = ic_ord_scan_byte(c);
    v |= (uint64_t)(b & 0x7f) << shift;
    if (!(b & 0x80)) return v;
  }
  return c->ok = false, 0;
}

static void ic_ord_scan_skip(ic_ord_cursor *c, uint64_t n) {
  if (n > ic_rec.end - c->at) c->ok = false;
  else c->at += n;
}

static void ic_ord_scan_str(ic_ord_cursor *c) { ic_ord_scan_skip(c, ic_ord_scan_num(c)); }

static void ic_ord_scan_strs(ic_ord_cursor *c) {
  for (uint64_t n = ic_ord_scan_num(c); n > 0 && c->ok; n--) ic_ord_scan_str(c);
}

/* With tasks, a recording ends before its first damaged event: a task that asks `cancelled()` until it is true would
 * never get to it. Without tasks the replay reports the damage when it gets there. */
static void ic_ord_scan(void) {
  ic_ord_cursor c = {ic_rec.at, true};
  uint64_t whole = c.at; /* up to here all events are fine */
  uint64_t task = 0, cap = 0;
  uint32_t count = 1;
  for (;; whole = c.at) {
    if (c.at == ic_rec.end) return;
    uint8_t tag = ic_ord_scan_byte(&c);
    switch (tag) {
      case '@': task = ic_ord_scan_num(&c); break;
      case 't': count++; break;
      case 's': case 'r': case 'y': case 'c': case 'z': case 'o': case 'e': case 'u': case 'm': case 'h': case 'a': break;
      case 'q': {
        uint64_t n = ic_ord_scan_num(&c);
        if (!c.ok || task >= count) goto damaged;
        if (task >= cap) {
          uint64_t more = count + 64;
          uint64_t *grown = realloc(ic_ord_cancels, more * sizeof *grown);
          if (grown == NULL) ic_panic("out of memory", "runtime");
          memset(grown + cap, 0, (more - cap) * sizeof *grown);
          ic_ord_cancels = grown;
          cap = more;
          ic_ord_cancels_len = (uint32_t)cap;
        }
        ic_ord_cancels[task] = n;
        break;
      }
      case 'X':
        ic_ord_scan_byte(&c);
        if (!c.ok || c.at != ic_rec.end) goto damaged;
        ic_ord_complete = true;
        return;
      case 'S': ic_ord_scan_skip(&c, 32); break;
      case 'I': if (ic_ord_scan_byte(&c)) ic_ord_scan_str(&c); break;
      case 'A': ic_ord_scan_strs(&c); break;
      case 'T': ic_ord_scan_num(&c); break;
      case 'G': case 'E': case 'F': case 'K': case 'R': case 'W': case 'P': case 'D': case 'L': case 'N': {
        ic_ord_scan_str(&c);
        bool ok = ic_ord_scan_byte(&c) != 0;
        if (tag == 'E' || tag == 'F' || tag == 'K') break;
        if (tag == 'G' ? !ok : (tag == 'W' || tag == 'P' || tag == 'D') && ok) break;
        if (tag == 'N' && ok) ic_ord_scan_num(&c);
        if ((tag == 'N' || tag == 'L') && ok) ic_ord_scan_strs(&c);
        else ic_ord_scan_str(&c);
        break;
      }
      default: goto damaged;
    }
    if (!c.ok) goto damaged;
  }
damaged:
  if (count > 1) ic_rec.end = whole;
}
#else
static void ic_rec_call(uint8_t tag) { ic_rec_byte(tag); }
static void ic_rec_called(void) { ic_rec_done(); }
static void ic_rec_my_turn(void) {}
static void ic_rec_say_task(void) {}
static void ic_rec_overflows(uint8_t tag) { (void)tag; }
static bool ic_ord_skips(char tag) { return (void)tag, false; }
#endif /* IC_RECORDABLE */

#ifdef IC_RECORDABLE
static void ic_rec_replay_exit(void) {
  if (!ic_rec_over) ic_order_last('N');
  if (ic_rec_mode != IC_REC_REPLAY || ic_rec_over || ic_rec.at == ic_rec.end) return;
  fflush(stdout);
  fprintf(stderr, "replay: the program ended before the recording did, after %llu call%s\n", (unsigned long long)ic_rec.events, ic_rec.events == 1 ? "" : "s");
}

static void ic_rec_exit(void) {
  if (!ic_rec_over) ic_order_last('N');
  ic_record_finish();
}

/* ------------------------------------------------------------------ starting */

static _Noreturn void ic_rec_cannot(const char *what, const char *why) {
  fprintf(stderr, "error: cannot %s `%s`: %s\n", what, ic_rec_path, why);
  exit(1);
}

static void ic_rec_start(const char *program) {
  ic_rec_fd = open(ic_rec_path, O_RDWR | O_CREAT | O_CLOEXEC, 0600); /* it may hold private data */
  struct stat st;
  if (ic_rec_fd < 0 || fstat(ic_rec_fd, &st) != 0) ic_rec_cannot("record to", strerror(errno));
  if (!S_ISREG(st.st_mode)) ic_rec_cannot("record to", "not a regular file");
  char magic[8];
  if (st.st_size > 0 && (pread(ic_rec_fd, magic, 8, 0) != 8 || memcmp(magic, IC_REC_MAGIC, 8) != 0)) {
    ic_rec_cannot("record to", "the file exists and is not a recording");
  }
  if (ftruncate(ic_rec_fd, 0) != 0) ic_rec_cannot("record to", strerror(errno));
  int e = ic_rec_resize(IC_REC_MIN);
  if (e != 0) ic_rec_cannot("record to", strerror(e));
  memcpy(ic_rec.map, IC_REC_MAGIC, 8);
  strncpy((char *)ic_rec.map + 16, program, IC_REC_ID - 1);
  ic_hash_priv_key_make();
  memcpy(ic_rec.map + IC_REC_KEY, ic_hash_priv_key, sizeof ic_hash_priv_key);
  ic_rec.at = IC_REC_HEADER;
  ic_rec_commit();
  ic_rec_set_mode(IC_REC_ON);
  atexit(ic_rec_exit);
}

static void ic_rec_open(const char *program) {
  int fd = open(ic_rec_path, O_RDONLY | O_CLOEXEC);
  struct stat st;
  if (fd < 0 || fstat(fd, &st) != 0) ic_rec_cannot("replay", strerror(errno));
  if (!S_ISREG(st.st_mode) || st.st_size < (off_t)IC_REC_HEADER) ic_rec_cannot("replay", "not a recording");
  void *map = mmap(NULL, (size_t)st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
  if (map == MAP_FAILED) ic_rec_cannot("replay", strerror(errno));
  close(fd);
  ic_rec.map = map;
  ic_rec.cap = (uint64_t)st.st_size;
  if (memcmp(ic_rec.map, IC_REC_MAGIC, 8) != 0) ic_rec_cannot("replay", "not a recording");
  memcpy(&ic_rec.end, ic_rec.map + 8, sizeof ic_rec.end);
  if (ic_rec.end < IC_REC_HEADER || ic_rec.end > ic_rec.cap) ic_rec_cannot("replay", "the recording is damaged");
  if (strncmp((const char *)ic_rec.map + 16, program, IC_REC_ID - 1) != 0) {
    fprintf(stderr, "replay: the program has changed since this recording was made\n");
  }
  ic_hash_priv_key_make();
  memcpy(ic_hash_priv_key, ic_rec.map + IC_REC_KEY, sizeof ic_hash_priv_key);
  ic_rec.at = IC_REC_HEADER;
  ic_ord_scan();
  ic_rec_set_mode(IC_REC_REPLAY);
  atexit(ic_rec_replay_exit);
}

void ic_record_init(const char *program) {
  const char *replay = getenv("ICHOR_REPLAY"), *record = getenv("ICHOR_RECORD");
  if (replay != NULL && replay[0] != 0) {
    ic_rec_path = replay;
    ic_rec_open(program);
  } else if (record != NULL && record[0] != 0) {
    ic_rec_path = record;
    ic_rec_start(program);
  }
}
#endif /* IC_RECORDABLE */

/* ------------------------------------------------------------------ the host functions
 *
 * Each asks the host and records the answer, or replays it: ic_rec_expect, read the answer, ic_rec_called. */

static int ic_rec_doing(uint8_t tag) { return ic_ord_skips((char)tag) ? IC_REC_OFF : ic_rec_mode; }

/* At the first use of Random. With tasks, the caller is between ic_order_begin('u') and ic_order_end. */
void ic_record_seed(uint64_t state[4]) {
  if (ic_rec_mode == IC_REC_OFF) return;
#ifdef IC_RECORDABLE
  if (ic_ord_held) { /* the seed is the event of this draw */
    if (ic_rec_mode == IC_REC_REPLAY) {
      if (ic_ord_begun != 'S') ic_order_impossible("a draw from Random that has no seed yet");
      memcpy(state, ic_rec_take(32), 32);
    } else {
      ic_rec_begin('S');
      ic_rec_bytes(state, 32);
      ic_rec_done();
    }
    ic_ord_begun = 0;
    return;
  }
#endif
  if (ic_rec_mode == IC_REC_REPLAY) {
    ic_rec_expect('S', NULL);
    memcpy(state, ic_rec_take(32), 32);
  } else {
    ic_rec_call('S');
    ic_rec_bytes(state, 32);
  }
  ic_rec_called();
}

bool ic_read_line(ic_str *out) {
  if (ic_rec_doing('I') == IC_REC_REPLAY) {
    ic_rec_expect('I', NULL);
    bool ok = ic_rec_take_bool();
    if (ok) *out = ic_rec_take_str();
    ic_rec_called();
    return ok;
  }
  bool ok = ic_host_read_line(out);
  if (ic_rec_doing('I') == IC_REC_ON) {
    ic_rec_call('I');
    ic_rec_byte(ok);
    if (ok) ic_rec_str(*out);
    ic_rec_called();
  }
  return ok;
}

ic_list ic_env_args(void) {
  if (ic_rec_doing('A') == IC_REC_REPLAY) {
    ic_rec_expect('A', NULL);
    ic_list l = ic_rec_take_strs();
    ic_rec_called();
    return l;
  }
  ic_list l = ic_host_env_args();
  if (ic_rec_doing('A') == IC_REC_ON) {
    ic_rec_call('A');
    ic_rec_strs(l);
    ic_rec_called();
  }
  return l;
}

bool ic_env_get(ic_str name, ic_str *out) {
  if (ic_rec_doing('G') == IC_REC_REPLAY) {
    ic_rec_expect('G', &name);
    bool ok = ic_rec_take_bool();
    if (ok) *out = ic_rec_take_str();
    ic_rec_called();
    return ok;
  }
  bool ok = ic_host_env_get(name, out);
  if (ic_rec_doing('G') == IC_REC_ON) {
    ic_rec_call('G');
    ic_rec_str(name);
    ic_rec_byte(ok);
    if (ok) ic_rec_str(*out);
    ic_rec_called();
  }
  return ok;
}

uint64_t ic_clock_now_ms(void) {
  if (ic_rec_doing('T') == IC_REC_REPLAY) {
    ic_rec_expect('T', NULL);
    uint64_t ms = ic_rec_take_num();
    ic_rec_called();
    return ms;
  }
  uint64_t ms = ic_host_clock_now_ms();
  if (ic_rec_doing('T') == IC_REC_ON) {
    ic_rec_call('T');
    ic_rec_num(ms);
    ic_rec_called();
  }
  return ms;
}

/* A yes/no question about a path. */
static bool ic_rec_ask(uint8_t tag, ic_str path, bool (*host)(ic_str)) {
  if (ic_rec_doing(tag) == IC_REC_REPLAY) {
    ic_rec_expect(tag, &path);
    bool ok = ic_rec_take_bool();
    ic_rec_called();
    return ok;
  }
  bool ok = host(path);
  if (ic_rec_doing(tag) == IC_REC_ON) {
    ic_rec_call(tag);
    ic_rec_str(path);
    ic_rec_byte(ok);
    ic_rec_called();
  }
  return ok;
}

bool ic_fs_exists(ic_str path) { return ic_rec_ask('E', path, ic_host_fs_exists); }
bool ic_fs_is_dir(ic_str path) { return ic_rec_ask('F', path, ic_host_fs_is_dir); }
bool ic_fs_is_link(ic_str path) { return ic_rec_ask('K', path, ic_host_fs_is_link); }

bool ic_fs_read(ic_str path, ic_str *out, ic_str *reason) {
  if (ic_rec_doing('R') == IC_REC_REPLAY) {
    ic_rec_expect('R', &path);
    bool ok = ic_rec_take_bool();
    if (ok) *out = ic_rec_take_str();
    else ic_rec_take_reason(reason);
    ic_rec_called();
    return ok;
  }
  bool ok = ic_host_fs_read(path, out, reason);
  if (ic_rec_doing('R') == IC_REC_ON) {
    ic_rec_call('R');
    ic_rec_str(path);
    ic_rec_byte(ok);
    ic_rec_str(ok ? *out : *reason);
    ic_rec_called();
  }
  return ok;
}

/* Fs.write, Fs.append and Fs.remove: a replay leaves the files alone and gives the old answer. */
static bool ic_rec_replay_change(uint8_t tag, ic_str path, ic_str *reason) {
  ic_rec_expect(tag, &path);
  bool ok = ic_rec_take_bool();
  if (!ok) ic_rec_take_reason(reason);
  ic_rec_called();
  return ok;
}

static void ic_rec_change(uint8_t tag, ic_str path, bool ok, ic_str reason) {
  ic_rec_call(tag);
  ic_rec_str(path);
  ic_rec_byte(ok);
  if (!ok) ic_rec_str(reason);
  ic_rec_called();
}

bool ic_fs_write(ic_str path, ic_str data, bool append, ic_str *reason) {
  uint8_t tag = append ? 'P' : 'W';
  if (ic_rec_doing(tag) == IC_REC_REPLAY) return ic_rec_replay_change(tag, path, reason);
  bool ok = ic_host_fs_write(path, data, append, reason);
  if (ic_rec_doing(tag) == IC_REC_ON) ic_rec_change(tag, path, ok, *reason);
  return ok;
}

bool ic_fs_remove(ic_str path, ic_str *reason) {
  if (ic_rec_doing('D') == IC_REC_REPLAY) return ic_rec_replay_change('D', path, reason);
  bool ok = ic_host_fs_remove(path, reason);
  if (ic_rec_doing('D') == IC_REC_ON) ic_rec_change('D', path, ok, *reason);
  return ok;
}

bool ic_fs_list(ic_str path, ic_list *out, ic_str *reason) {
  if (ic_rec_doing('L') == IC_REC_REPLAY) {
    ic_rec_expect('L', &path);
    bool ok = ic_rec_take_bool();
    if (ok) *out = ic_rec_take_strs();
    else ic_rec_take_reason(reason);
    ic_rec_called();
    return ok;
  }
  bool ok = ic_host_fs_list(path, out, reason);
  if (ic_rec_doing('L') == IC_REC_ON) {
    ic_rec_call('L');
    ic_rec_str(path);
    ic_rec_byte(ok);
    if (ok) ic_rec_strs(*out);
    else ic_rec_str(*reason);
    ic_rec_called();
  }
  return ok;
}

bool ic_net_send(ic_str url, ic_str method, ic_list headers, ic_str body, uint64_t timeout_ms, int64_t *status, ic_list *out,
                 ic_str *reason) {
  if (ic_rec_doing('N') == IC_REC_OFF) return ic_host_net_send(url, method, headers, body, timeout_ms, status, out, reason);
  ic_str what = {0, 0, 0};
  ic_str_push(&what, method);
  ic_str_push_bytes(&what, " ", 1);
  ic_str_push(&what, url);
  bool ok;
  if (ic_rec_doing('N') == IC_REC_REPLAY) {
    ic_rec_expect('N', &what);
    ok = ic_rec_take_bool();
    if (ok) {
      *status = (int64_t)ic_rec_take_num();
      *out = ic_rec_take_strs();
    } else {
      ic_rec_take_reason(reason);
    }
    ic_rec_called();
  } else {
    ok = ic_host_net_send(url, method, headers, body, timeout_ms, status, out, reason);
    ic_rec_call('N');
    ic_rec_str(what);
    ic_rec_byte(ok);
    if (ok) {
      ic_rec_num((uint64_t)*status);
      ic_rec_strs(*out);
    } else {
      ic_rec_str(*reason);
    }
    ic_rec_called();
  }
  ic_free(what.ptr);
  return ok;
}
