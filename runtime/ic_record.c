/* Recording and replaying a run. See ic_record.h.
 *
 * File format (integers in the byte order of the machine, which is little-endian on every
 * platform the runtime supports):
 *
 *   0   8 bytes   "ICHREC2\n"; "ICHREC1\n" is the same without tasks, and can still be replayed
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
#include "ic_step.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#define IC_REC_MAGIC "ICHREC2\n"
#define IC_REC_MAGIC_1 "ICHREC1\n"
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

/* replay: the source is not the recorded one. Output may then differ, everything else may not. */
static bool ic_rec_changed = false;

bool ic_replaying(void) { return ic_rec_mode == IC_REC_REPLAY; }

/* The process is ending although tasks still run (ic_order_last), or the replay was stopped: from here on
 * the mode stays as it is, so that no task takes the program for one that is not recorded. */
static _Atomic bool ic_rec_over = false;

static void ic_rec_my_turn(uint8_t tag);
static void ic_rec_say_task(void);
static void ic_rec_count(void);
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
  ic_step_ends("the replay stops", NULL, 0, NULL);
  ic_rec_over = true;
  exit(IC_REC_DIVERGED);
}

/* The same program did something else. Its answers were the recorded ones, so that cannot be its own doing. */
static void ic_rec_blame(void) {
  if (!ic_rec_changed) fputs("\n  The program has not changed, so this is an error in Ichor.", stderr);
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
    case 'x': return "the end of the task"; /* no event: only what a task waits for */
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
  ic_rec_my_turn(tag);
  ic_rec_count();
  if (ic_rec.at == ic_rec.end || (ic_rec_changed && ic_rec.map[ic_rec.at] == 'X')) {
    fflush(stdout);
    fprintf(stderr, "replay: the recording ends here, after %llu calls; the program goes on with ",
            (unsigned long long)(ic_rec.events - 1));
    ic_rec_say_call(tag, key);
    ic_rec_say_task();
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
  ic_rec_blame();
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
 *   o hash                    print, println, eprintln, dbg; four bytes that depend on the text
 *   e                         an element of `first` ended, or one of `gather` failed
 *   m h                       Mutex.lock, and a call of a handler that tasks share: it is held now
 *   a                         load, store or add of an Atomic
 *   u                         a draw from Random; if it is the first of all, its event is S
 *   q count                   that call of `cancelled()` by this task was the first to answer true
 *   X kind                    the program ended; always the last event, or the recording was cut off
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
  /* replay: */
  _Atomic uint8_t state; /* IC_ORD_RUNS and so on */
  _Atomic uint8_t wants; /* IC_ORD_WAITS: the tag of the event */
  _Atomic bool go;       /* IC_ORD_WAITS for an output or the end: do it without waiting any longer */
  _Atomic bool ended;    /* changed under ic_ord_ends */
  ic_order_task *parent;
  _Atomic(ic_order_task *) joins; /* IC_ORD_JOINS: until this one has ended */
  /* the task's events in the recording, if the source has changed: the hash of an output, 0 for the others */
  const uint32_t *plan;
  uint32_t plan_len, plan_at;
  ic_track *track; /* its steps (ic_step.h) */
};

/* What a task does during a replay. All but the first need another task to go on. */
enum { IC_ORD_RUNS, IC_ORD_WAITS, IC_ORD_JOINS, IC_ORD_LOCKS };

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
typedef struct {
  uint64_t cancel_at;
  uint32_t *plan;
  uint32_t len, cap;
} ic_ord_plan;
static ic_ord_plan *ic_ord_plans = NULL; /* by task number */
static uint32_t ic_ord_plans_len = 0;
static bool ic_rec_early = false; /* replay: a program with tasks ended where the recorded one went on */
static _Atomic bool ic_ord_past = false; /* a changed program went on where the recorded one ended */
static pthread_mutex_t ic_ord_ends = PTHREAD_MUTEX_INITIALIZER;

/* Not a pthread mutex: a stack overflow has to take the lock inside a signal handler. */
static void ic_ord_sleep(_Atomic uint32_t *word, uint32_t seen) {
#ifdef __linux__
  syscall(SYS_futex, word, FUTEX_WAIT_PRIVATE, seen, NULL, NULL, 0);
#else
  struct timespec ts = {0, 50000};
  if (atomic_load(word) == seen) nanosleep(&ts, NULL);
#endif
}

/* The same for a while: the start is 1 ms, and it doubles up to 64. */
static void ic_ord_doze(_Atomic uint32_t *word, uint32_t seen, long *ms) {
  struct timespec ts = {0, *ms * 1000000};
#ifdef __linux__
  syscall(SYS_futex, word, FUTEX_WAIT_PRIVATE, seen, &ts, NULL, 0);
#else
  if (atomic_load(word) == seen) nanosleep(&ts, NULL);
#endif
  if (*ms < 64) *ms *= 2;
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
static void ic_ord_stop_with(uint32_t ender, bool all_wait) {
  static atomic_flag reported = ATOMIC_FLAG_INIT;
  if (atomic_flag_test_and_set(&reported)) ic_ord_wait_for_exit();
  fflush(stdout);
  ic_step_over(ender, all_wait);
}

static void ic_ord_stop_once(void) { ic_ord_stop_with(ic_ord_me->number, false); }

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

static _Thread_local uint32_t ic_ord_text; /* the hash of the output between ic_order_output and ic_order_end */

static void ic_ord_write(char tag) {
  ic_rec_begin((uint8_t)tag);
  if (tag == 'o') ic_rec_bytes(&ic_ord_text, sizeof ic_ord_text);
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

static void ic_rec_count(void) {
  ic_rec.events++;
  ic_ord_me->plan_at++;
  ic_step_event();
}

static void ic_ord_wake_task(ic_order_task *t) {
  atomic_fetch_add(&t->wakes, 1);
  ic_ord_wake(&t->wakes);
}

/* The next event belongs to a task that will not do anything. */
static _Noreturn void ic_ord_nobody(uint32_t task, const char *why) {
  ic_ord_stop_once();
  fputs("replay: the program no longer does what was recorded\n  in the recording: ", stderr);
  if (ic_rec.at < ic_rec.end) ic_rec_say_call(ic_rec.map[ic_rec.at], NULL);
  fprintf(stderr, " in task %u, which %s", (unsigned)task, why);
  ic_rec_blame();
  ic_rec_stop();
}

/* Finds out whose event is next. The caller has the turn, or no other task exists. */
static void ic_order_settle(void) {
  uint32_t next = IC_ORD_END;
  if (ic_rec.at < ic_rec.end) {
    if (ic_rec.map[ic_rec.at] == '@') {
      ic_rec.at++;
      uint64_t n = ic_rec_take_num();
      if (ic_rec.at == ic_rec.end) ic_rec_damaged();
      ic_rec.task = (uint32_t)n;
      if (n >= ic_ord_count) ic_ord_nobody(ic_rec.task, "has not started");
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
      ic_ord_wake_task(u);
    }
    return;
  }
  atomic_store(&ic_ord_turn, next);
  if (next == me) return;
  ic_ord_pause();
  /* If it has ended and still has the turn, it never used it. (Or it sees the turn when it ends: ic_order_leave.) If the turn
   * has moved on, it was quick: it used the turn, and ended after that. */
  if (atomic_load(&t->ended) && atomic_load(&ic_ord_turn) == next) ic_ord_nobody(next, "has ended");
  ic_ord_wake_task(t);
}

static _Thread_local bool ic_ord_overflowed = false;

static _Noreturn void ic_ord_diverged(uint8_t now, uint8_t have) {
  ic_ord_stop_once();
  fprintf(stderr, "replay: the program no longer does what was recorded\n  event %llu now:     ", (unsigned long long)ic_rec.events);
  ic_rec_say_call(now, NULL);
  fprintf(stderr, " in task %u\n  in the recording: ", (unsigned)ic_ord_me->number);
  ic_rec_say_call(have, NULL);
  if (!ic_ord_overflowed) ic_rec_blame(); /* how much stack a function needs depends on the build */
  ic_rec_stop();
}

void ic_order_impossible(const char *what) {
  ic_ord_stop_once();
  fprintf(stderr, "replay: event %llu cannot happen here: %s", (unsigned long long)ic_rec.events, what);
  ic_rec_blame();
  ic_rec_stop();
}

/* Can no other task go on? The caller holds the turn, or nobody will ever get it again: so no task that waits for its
 * turn wakes up, none is started, and a task that is blocked now stays blocked unless one that runs ends.
 *
 * In a changed program an output may be in the way, or an end that the recording does not have: with `let_through` it
 * happens now, and the answer is no.
 *
 * `lock` is what the caller waits for, if it is a lock. What it waits for may have come since it last looked. That is
 * settled here, before anything is let through too early. */
static bool ic_ord_stuck(pthread_mutex_t *lock, bool let_through) {
  bool stuck = true;
  pthread_mutex_lock(&ic_ord_ends);
  for (uint32_t i = 0; i < ic_ord_count && stuck; i++) {
    ic_order_task *t = i == 0 ? &ic_ord_main : ic_ord_tasks[i];
    if (atomic_load(&t->ended)) continue;
    if (atomic_load(&t->go)) stuck = false;
    uint8_t state = atomic_load(&t->state);
    ic_order_task *joins = atomic_load(&t->joins);
    if (state != IC_ORD_WAITS && !(t == ic_ord_me && state == IC_ORD_LOCKS) && !(state == IC_ORD_JOINS && !atomic_load(&joins->ended))) stuck = false;
  }
  if (stuck && lock != NULL && pthread_mutex_trylock(lock) == 0) { /* everybody else is blocked: it stays free */
    pthread_mutex_unlock(lock);
    stuck = false;
  }
  for (const char *tag = "oX"; let_through && ic_rec_changed && *tag != 0 && stuck; tag++) {
    for (uint32_t i = 0; i < ic_ord_count && stuck; i++) {
      ic_order_task *t = i == 0 ? &ic_ord_main : ic_ord_tasks[i];
      if (atomic_load(&t->ended) || atomic_load(&t->state) != IC_ORD_WAITS || atomic_load(&t->wants) != (uint8_t)*tag) continue;
      atomic_store(&t->go, true);
      ic_ord_wake_task(t);
      stuck = false;
    }
  }
  pthread_mutex_unlock(&ic_ord_ends);
  return stuck;
}

static void ic_ord_say_who(const ic_order_task *t) {
  if (t == &ic_ord_main) fputs("main", stderr);
  else fprintf(stderr, "task %u", (unsigned)t->number);
}

/* What every task is waiting for, once none can go on. */
static _Noreturn void ic_ord_say_all(void) {
  unsigned said = 0, more = 0;
  for (uint32_t i = 0; i < ic_ord_count; i++) {
    ic_order_task *t = i == 0 ? &ic_ord_main : ic_ord_tasks[i];
    if (atomic_load(&t->ended)) continue;
    if (++said > 20) {
      more++;
      continue;
    }
    fputs("\n  ", stderr);
    ic_ord_say_who(t);
    switch (atomic_load(&t->state)) {
      case IC_ORD_JOINS:
        fputs(": waits for ", stderr);
        ic_ord_say_who(atomic_load(&t->joins));
        fputs(" to end", stderr);
        break;
      case IC_ORD_LOCKS: fputs(": waits for a lock that another task holds", stderr); break;
      default: fprintf(stderr, ": %s", ic_rec_name(atomic_load(&t->wants)));
    }
  }
  if (more > 0) fprintf(stderr, "\n  and %u more", more);
  ic_rec_stop();
}

static _Noreturn void ic_ord_ends_here(void) {
  ic_ord_stop_with(ic_rec.task, true); /* whoever finds out first is here, so the last event says whose steps matter */
  fprintf(stderr, "replay: the recording ends here, after %llu events. What each task does next:", (unsigned long long)ic_rec.events);
  ic_ord_say_all();
}

/* The caller has the turn for the event `have`, cannot use it, and no other task can go on. */
static _Noreturn void ic_ord_deadlock(uint8_t have) {
  ic_ord_stop_with(ic_ord_me->number, true);
  fputs("replay: the program no longer does what was recorded, and no task can go on\n  in the recording: ", stderr);
  ic_ord_say_who(ic_ord_me);
  fprintf(stderr, " goes on with %s", ic_rec_name(have));
  ic_rec_blame();
  fputs("\n  now:", stderr);
  ic_ord_say_all();
}

/* Waits until the next event is the calling task's. `wants` is what the task is about to do. False if it should do it
 * without its turn: an output or an end that others wait for, or the end of a program that has gone on after its recording. */
static bool ic_ord_wait_turn(uint8_t wants) {
  ic_order_task *t = ic_ord_me;
  long ms = 1;
  for (int i = 0;; i++) {
    uint32_t seen = atomic_load(&t->wakes);
    uint32_t turn = atomic_load(&ic_ord_turn);
    if (turn == t->number) break;
    if (atomic_exchange(&t->go, false)) return false;
    if (wants == 'X' && atomic_load(&ic_ord_past)) return false;
    if (i < 200 && turn != IC_ORD_END) {
      ic_ord_relax();
      continue;
    }
    atomic_store(&t->wants, wants);
    ic_step_waits(true);
    atomic_store(&t->state, IC_ORD_WAITS);
    if (turn != IC_ORD_END) ic_ord_sleep(&t->wakes, seen);
    else if (ic_ord_stuck(NULL, true)) ic_ord_ends_here();
    else ic_ord_doze(&t->wakes, seen, &ms);
    atomic_store(&t->state, IC_ORD_RUNS);
    ic_step_waits(false);
  }
  ic_ord_held = 1;
  return true;
}

/* The next event is an output of the calling task, and the changed program does not have it any more. */
static void ic_ord_drop_output(void) {
  ic_rec_take(1 + sizeof ic_ord_text);
  ic_rec_count();
  ic_ord_held = 0;
  ic_order_settle();
}

static bool ic_ord_next_is(char tag) { return ic_rec.at < ic_rec.end && ic_rec.map[ic_rec.at] == (uint8_t)tag; }

/* Waits for the turn, for anything but an output. */
static bool ic_ord_reach(uint8_t wants) {
  while (ic_ord_wait_turn(wants)) {
    if (!ic_rec_changed || !ic_ord_next_is('o')) return true;
    ic_ord_drop_output();
  }
  return false;
}

static void ic_rec_overflows(uint8_t tag) {
  if (ic_rec_changed || tag != 'X' || *ic_rec_take(1) != 'S') return;
  /* the stack ended inside this operation; how much of it the runtime needs differs a little */
  ic_ord_ending = 1;
  ic_rec_over = true;
  ic_stack_overflow_exit();
}

char ic_order_take(const char *tags) {
  if (ic_ord_skips(tags[0])) return tags[0];
  ic_ord_pause();
  if (!ic_order_on()) ic_order_settle(); /* `main` alone, about to start a task */
  ic_ord_reach((uint8_t)tags[0]);
  uint8_t tag = *ic_rec_take(1);
  if (tag == 'X' && ic_rec_changed) {
    ic_ord_stop_once();
    fprintf(stderr, "replay: the recording ends here, after %llu events; the program goes on with ", (unsigned long long)ic_rec.events);
    ic_rec_say_call((uint8_t)tags[0], NULL);
    fprintf(stderr, " in ");
    ic_ord_say_who(ic_ord_me);
    ic_rec_stop();
  }
  ic_rec_count();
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

/* The calling task started `t` and waits until it has ended. */
void ic_order_join(ic_order_task *t) {
  ic_order_task *me = ic_ord_me;
  long ms = 1;
  if (t == NULL || ic_rec_mode != IC_REC_REPLAY) return;
  ic_step_waits(true);
  atomic_store(&me->joins, t);
  atomic_store(&me->state, IC_ORD_JOINS);
  for (;;) {
    uint32_t seen = atomic_load(&me->wakes);
    if (atomic_load(&t->ended)) break;
    if (atomic_load(&ic_ord_turn) != me->number) {
      ic_ord_sleep(&me->wakes, seen);
      ms = 1;
      continue;
    }
    /* what comes next is this task's, after `t` ends. If `t` waits for something too, they wait for each other. */
    bool gone = ic_rec_changed && ic_ord_next_is('o'); /* an output that the program does not have any more */
    if (ic_ord_stuck(NULL, !gone)) {
      if (!gone) ic_ord_deadlock(ic_rec.map[ic_rec.at]);
      ic_ord_drop_output();
      ms = 1;
      continue;
    }
    ic_ord_doze(&me->wakes, seen, &ms);
  }
  atomic_store(&me->state, IC_ORD_RUNS);
  ic_step_waits(false);
}

/* Replay, with the turn: whoever holds the lock gives it back without an event of its own, or that would come first. */
void ic_order_lock(pthread_mutex_t *mu, char tag) {
  long ms = 1;
  if (pthread_mutex_trylock(mu) == 0) return;
  ic_step_waits(true);
  atomic_store(&ic_ord_me->state, IC_ORD_LOCKS);
#ifdef __APPLE__
  while (pthread_mutex_trylock(mu) != 0) {
    ic_ord_doze(&ic_ord_me->wakes, atomic_load(&ic_ord_me->wakes), &ms);
#else
  for (;;) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    ts.tv_nsec += ms * 1000000;
    if (ts.tv_nsec >= 1000000000) ts.tv_nsec -= 1000000000, ts.tv_sec++;
    if (pthread_mutex_timedlock(mu, &ts) == 0) break;
    if (ms < 64) ms *= 2;
#endif
    if (ic_ord_stuck(mu, true)) ic_ord_deadlock((uint8_t)tag);
  }
  atomic_store(&ic_ord_me->state, IC_ORD_RUNS);
  ic_step_waits(false);
}

/* The calling task has ended. Has it done everything that the recording has of it? */
void ic_order_leave(void) {
  ic_order_task *t = ic_ord_me;
  if (t == &ic_ord_main || ic_rec_mode != IC_REC_REPLAY) {
    ic_step_task_ends();
    return;
  }
  while (t->plan_at < t->plan_len) { /* only if the program has changed */
    ic_ord_wait_turn('x');
    if (ic_ord_next_is('o')) {
      ic_ord_drop_output();
      continue;
    }
    if (!ic_ord_next_is('X')) {
      ic_rec_count();
      ic_ord_diverged('x', *ic_rec_take(1));
    }
    /* here the recorded program ended, and this one goes on: with what, nobody knows */
    atomic_store(&ic_ord_past, true);
    ic_rec.at = ic_rec.end;
    ic_order_pass();
    break;
  }
  ic_step_task_ends();
  pthread_mutex_lock(&ic_ord_ends);
  atomic_store(&t->ended, true);
  pthread_mutex_unlock(&ic_ord_ends);
  if (atomic_load(&ic_ord_turn) == t->number) ic_ord_nobody(t->number, "has ended");
  ic_ord_wake_task(t->parent);
}

/* ---- both */

static void ic_ord_plan_for(ic_order_task *t) {
  if (t->number >= ic_ord_plans_len) return;
  const ic_ord_plan *p = &ic_ord_plans[t->number];
  t->cancel_at = p->cancel_at;
  t->plan = p->plan;
  t->plan_len = p->len;
}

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
    t->parent = ic_ord_me;
    ic_ord_plan_for(t);
    t->track = ic_step_spawn(t->number);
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
  ic_step_task_begins(t != NULL ? t->track : NULL);
}

void ic_order_joined(ic_order_task *t) {
  if (t == NULL) return;
  ic_ord_children--;
  ic_step_joined(t->track);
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

static uint32_t ic_ord_hash(uint32_t h, const void *p, uint64_t n) {
  const uint8_t *b = p;
  for (uint64_t i = 0; i < n; i++) h = (h ^ b[i]) * 16777619u;
  return h;
}

void ic_order_output(const void *a, uint64_t a_len, const void *b, uint64_t b_len) {
  if (!ic_order_on() || ic_ord_skips('o')) return;
  uint32_t h = ic_ord_hash(ic_ord_hash(2166136261u, a, a_len), b, b_len);
  if (h == 0) h = 1;
  if (!ic_rec_changed) {
    uint32_t have;
    ic_ord_text = h;
    ic_order_begin('o');
    if (ic_rec_mode != IC_REC_REPLAY) return;
    memcpy(&have, ic_rec_take(sizeof have), sizeof have);
    if (have != h) ic_order_impossible("the output is not the recorded one");
    return;
  }
  /* Does the recording have it before this task does anything else? If not, it is new. */
  ic_order_task *t = ic_ord_me;
  uint32_t at = t->plan_at;
  ic_ord_room();
  while (at < t->plan_len && t->plan[at] != h && t->plan[at] != 0 && at - t->plan_at < 1000) at++;
  if (at == t->plan_len || t->plan[at] != h) return;
  for (;;) {
    if (!ic_ord_wait_turn('o')) return;
    if (t->plan_at == at) break;
    ic_ord_drop_output();
  }
  ic_rec_take(1 + sizeof h);
  ic_rec_count();
  ic_ord_begun = 'o';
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

static void ic_rec_my_turn(uint8_t tag) {
  if (ic_order_on()) {
    ic_ord_room();
    ic_ord_pause();
    ic_ord_reach(tag);
    return;
  }
  ic_order_settle(); /* `main` alone: the next event is its own, or there is none */
  while (ic_rec_changed && ic_ord_next_is('o')) ic_ord_drop_output();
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
      if (atomic_load(&ic_ord_turn) == IC_ORD_END) ic_ord_wait_turn('q');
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
    ic_ord_overflowed = kind == 'S';
    if (!ic_ord_held && ic_rec_changed) {
      /* It may end somewhere else, or in another way. */
      if (ic_ord_reach('X') && ic_ord_next_is('X')) ic_rec_take(2);
      else ic_rec_early = !atomic_load(&ic_ord_past) && ic_rec.at < ic_rec.end;
    } else if (!ic_ord_held) {
      ic_ord_wait_turn('X');
      ic_rec_count();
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
  if (ic_rec_mode == IC_REC_REPLAY) ic_step_over(ic_ord_me->number, false);
}

#ifdef IC_STEPPING
void ic_order_await(void) {
  if (ic_order_replaying()) ic_ord_wait_turn('x');
}
#endif

/* ---- before a replay: finds the calls of `cancelled()` that answer true, and what each task will do */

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

static ic_ord_plan *ic_ord_plan_of(uint64_t task) {
  if (task >= ic_ord_plans_len) {
    uint32_t more = (uint32_t)task + 1 + ic_ord_plans_len;
    ic_ord_plan *grown = realloc(ic_ord_plans, more * sizeof *grown);
    if (grown == NULL) ic_panic("out of memory", "runtime");
    memset(grown + ic_ord_plans_len, 0, (more - ic_ord_plans_len) * sizeof *grown);
    ic_ord_plans = grown;
    ic_ord_plans_len = more;
  }
  return &ic_ord_plans[task];
}

static void ic_ord_plan_add(ic_ord_plan *p, uint32_t hash) {
  if (p->len == p->cap) {
    p->cap = p->cap ? p->cap * 2 : 16;
    p->plan = realloc(p->plan, p->cap * sizeof *p->plan);
    if (p->plan == NULL) ic_panic("out of memory", "runtime");
  }
  p->plan[p->len++] = hash;
}

/* With tasks, a recording ends before its first damaged event: a task that asks `cancelled()` until it is true would
 * never get to it. Without tasks the replay reports the damage when it gets there. */
static void ic_ord_scan(void) {
  ic_ord_cursor c = {ic_rec.at, true};
  uint64_t whole = c.at; /* up to here all events are fine */
  uint64_t task = 0;
  uint32_t count = 1;
  for (;; whole = c.at) {
    if (c.at == ic_rec.end) return;
    uint32_t text = 0;
    uint8_t tag = ic_ord_scan_byte(&c);
    switch (tag) {
      case '@':
        task = ic_ord_scan_num(&c);
        if (!c.ok || task >= count) goto damaged;
        continue;
      case 't': count++; break;
      case 's': case 'r': case 'y': case 'c': case 'z': case 'e': case 'u': case 'm': case 'h': case 'a': break;
      case 'o':
        if (ic_rec.end - c.at < sizeof text) goto damaged;
        memcpy(&text, ic_rec.map + c.at, sizeof text);
        c.at += sizeof text;
        break;
      case 'q': {
        uint64_t n = ic_ord_scan_num(&c);
        if (c.ok) ic_ord_plan_of(task)->cancel_at = n;
        break;
      }
      case 'X':
        ic_ord_scan_byte(&c);
        if (!c.ok || c.at != ic_rec.end) goto damaged;
        break;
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
    if (ic_rec_changed) ic_ord_plan_add(ic_ord_plan_of(task), text);
  }
damaged:
  if (count > 1) ic_rec.end = whole;
}
#else
static void ic_rec_call(uint8_t tag) { ic_rec_byte(tag); }
static void ic_rec_called(void) { ic_rec_done(); }
static void ic_rec_my_turn(uint8_t tag) { (void)tag; }
static void ic_rec_count(void) { ic_rec.events++; }
static void ic_rec_say_task(void) {}
static void ic_rec_overflows(uint8_t tag) { (void)tag; }
static bool ic_ord_skips(char tag) { return (void)tag, false; }
#endif /* IC_RECORDABLE */

#ifdef IC_RECORDABLE
static void ic_rec_replay_exit(void) {
  if (!ic_rec_over) ic_order_last('N');
  if (ic_rec_mode != IC_REC_REPLAY || (ic_rec_over && !ic_rec_early) || ic_rec.at == ic_rec.end) return;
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

static bool ic_rec_is_magic(const void *p) { return memcmp(p, IC_REC_MAGIC, 8) == 0 || memcmp(p, IC_REC_MAGIC_1, 8) == 0; }

static void ic_rec_start(const char *program) {
  ic_rec_fd = open(ic_rec_path, O_RDWR | O_CREAT | O_CLOEXEC, 0600); /* it may hold private data */
  struct stat st;
  if (ic_rec_fd < 0 || fstat(ic_rec_fd, &st) != 0) ic_rec_cannot("record to", strerror(errno));
  if (!S_ISREG(st.st_mode)) ic_rec_cannot("record to", "not a regular file");
  char magic[8];
  if (st.st_size > 0 && (pread(ic_rec_fd, magic, 8, 0) != 8 || !ic_rec_is_magic(magic))) {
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
  if (!ic_rec_is_magic(ic_rec.map)) ic_rec_cannot("replay", "not a recording");
  memcpy(&ic_rec.end, ic_rec.map + 8, sizeof ic_rec.end);
  if (ic_rec.end < IC_REC_HEADER || ic_rec.end > ic_rec.cap) ic_rec_cannot("replay", "the recording is damaged");
  if (strncmp((const char *)ic_rec.map + 16, program, IC_REC_ID - 1) != 0) {
    ic_rec_changed = true;
    fprintf(stderr, "replay: the program has changed since this recording was made\n");
  }
  ic_hash_priv_key_make();
  memcpy(ic_hash_priv_key, ic_rec.map + IC_REC_KEY, sizeof ic_hash_priv_key);
  ic_rec.at = IC_REC_HEADER;
  ic_ord_scan();
  ic_ord_plan_for(&ic_ord_main);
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

/* For `--trace`: the call `tag` about `key` was answered with `word`, then `text` in quotes; one of them may be NULL. */
static void ic_rec_trace(uint8_t tag, const ic_str *key, const ic_str *text, const char *word) {
  ic_step_answer(ic_rec_name(tag), key ? key->ptr : NULL, key ? key->len : 0, word,
                 text ? text->ptr : NULL, text ? text->len : 0);
}

/* The same for a number, of things that are called `what`. */
static void ic_rec_trace_count(uint8_t tag, const ic_str *key, uint64_t n, const char *what) {
  char answer[64];
  snprintf(answer, sizeof answer, what ? "%llu %s%s" : "%llu", (unsigned long long)n, what, n == 1 ? "" : "s");
  ic_rec_trace(tag, key, NULL, answer);
}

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
    ic_rec_trace('S', NULL, NULL, "the seed");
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
    ic_rec_trace('I', NULL, ok ? out : NULL, ok ? NULL : "None");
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
    ic_rec_trace_count('A', NULL, l.len, "argument");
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
    ic_rec_trace('G', &name, ok ? out : NULL, ok ? NULL : "None");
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
    ic_rec_trace_count('T', NULL, ms, NULL);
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
    ic_rec_trace(tag, &path, NULL, ok ? "true" : "false");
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
    ic_rec_trace('R', &path, ok ? out : reason, ok ? NULL : "error");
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
  ic_rec_trace(tag, &path, ok ? NULL : reason, ok ? "done" : "error");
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
    if (ok) ic_rec_trace_count('L', &path, out->len, "name");
    else ic_rec_trace('L', &path, reason, "error");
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
      ic_rec_trace_count('N', &what, (uint64_t)*status, NULL);
    } else {
      ic_rec_take_reason(reason);
      ic_rec_trace('N', &what, reason, "error");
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
