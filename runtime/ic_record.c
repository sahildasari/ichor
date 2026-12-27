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
 * The file is mapped into memory while recording. What a program stored there reaches the file
 * however the process ends, `kill -9` included, and costs no system call. The length in the
 * header is updated after each complete event, so a reader never sees half of one.
 */
#define _GNU_SOURCE
#include "ic_record.h"
#include "ic_map.h"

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
static int ic_rec_mode = IC_REC_OFF;
#define ic_rec_set_mode(m) (ic_rec_mode = (m))
#else
/* An ordinary program: the mode is a constant, and the compiler drops all of the recorder. */
#define ic_rec_mode IC_REC_OFF
#define ic_rec_set_mode(m) ((void)(m))
#endif
static const char *ic_rec_path = "";
static int ic_rec_fd = -1;
static uint8_t *ic_rec_map = NULL;
static uint64_t ic_rec_cap = 0;
static uint64_t ic_rec_at = 0;  /* recording: end of the event being written; replay: position */
static uint64_t ic_rec_end = 0; /* replay: bytes in use */
static uint64_t ic_rec_events = 0;

bool ic_replaying(void) { return ic_rec_mode == IC_REC_REPLAY; }

/* ------------------------------------------------------------------ writing */

static void ic_rec_commit(void) {
  /* the event's bytes are stored before the length that includes them */
  __atomic_store_n((uint64_t *)(void *)(ic_rec_map + 8), ic_rec_at, __ATOMIC_RELEASE);
}

void ic_record_finish(void) {
  if (ic_rec_mode != IC_REC_ON) return;
  ic_rec_set_mode(IC_REC_OFF);
  uint64_t used;
  memcpy(&used, ic_rec_map + 8, sizeof used);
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
  if (ic_rec_map != NULL) munmap(ic_rec_map, (size_t)ic_rec_cap);
  ic_rec_map = map;
  ic_rec_cap = cap;
  return 0;
}

static void ic_rec_bytes(const void *p, uint64_t n) {
  if (ic_rec_mode != IC_REC_ON) return;
  if (n > ic_rec_cap - ic_rec_at) {
    uint64_t cap = ic_rec_cap;
    while (cap < UINT64_MAX / 4 && n > cap - ic_rec_at) cap *= 2;
    int e = ic_rec_resize(cap);
    if (e != 0) {
      /* the program matters more than its recording: go on without it */
      ic_record_finish();
      fflush(stdout);
      fprintf(stderr, "warning: the recording `%s` ends early: %s\n", ic_rec_path, strerror(e));
      return;
    }
  }
  if (n) memcpy(ic_rec_map + ic_rec_at, p, (size_t)n);
  ic_rec_at += n;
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
  ic_rec_set_mode(IC_REC_OFF);
  exit(IC_REC_DIVERGED);
}

static _Noreturn void ic_rec_damaged(void) {
  fflush(stdout);
  fprintf(stderr, "replay: the recording `%s` is damaged", ic_rec_path);
  ic_rec_stop();
}

static const uint8_t *ic_rec_take(uint64_t n) {
  if (n > ic_rec_end - ic_rec_at) ic_rec_damaged();
  const uint8_t *p = ic_rec_map + ic_rec_at;
  ic_rec_at += n;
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
    default: ic_rec_damaged();
  }
}

static bool ic_rec_keyed(uint8_t tag) { return strchr("GEFKRWPDLN", tag) != NULL; }

static void ic_rec_say_call(uint8_t tag, const ic_str *key) {
  if (key == NULL) fprintf(stderr, "%s()", ic_rec_name(tag));
  else fprintf(stderr, "%s(\"%.*s\"%s)", ic_rec_name(tag), (int)(key->len > 200 ? 200 : key->len), (const char *)key->ptr,
               tag == 'W' || tag == 'P' ? ", .." : "");
}

/* The program makes the call `tag` about `key`: is that what the recording has next? */
static void ic_rec_expect(uint8_t tag, const ic_str *key) {
  ic_rec_events++;
  if (ic_rec_at == ic_rec_end) {
    fflush(stdout);
    fprintf(stderr, "replay: the recording ends here, after %llu calls; the program goes on with ",
            (unsigned long long)(ic_rec_events - 1));
    ic_rec_say_call(tag, key);
    ic_rec_stop();
  }
  uint8_t have = *ic_rec_take(1);
  (void)ic_rec_name(have); /* an unknown tag is damage */
  ic_str at = {0, 0, 0};
  if (ic_rec_keyed(have)) at = ic_rec_view();
  if (have == tag && (key == NULL || (at.len == key->len && (at.len == 0 || memcmp(at.ptr, key->ptr, (size_t)at.len) == 0)))) return;
  fflush(stdout);
  fprintf(stderr, "replay: the program no longer does what was recorded\n  call %llu now:      ", (unsigned long long)ic_rec_events);
  ic_rec_say_call(tag, key);
  fprintf(stderr, "\n  in the recording: ");
  ic_rec_say_call(have, ic_rec_keyed(have) ? &at : NULL);
  ic_rec_stop();
}

#ifdef IC_RECORDABLE
static void ic_rec_replay_exit(void) {
  if (ic_rec_mode != IC_REC_REPLAY || ic_rec_at == ic_rec_end) return;
  fflush(stdout);
  fprintf(stderr, "replay: the program ended before the recording did, after %llu call%s\n", (unsigned long long)ic_rec_events, ic_rec_events == 1 ? "" : "s");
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
  memcpy(ic_rec_map, IC_REC_MAGIC, 8);
  strncpy((char *)ic_rec_map + 16, program, IC_REC_ID - 1);
  ic_hash_priv_key_make();
  memcpy(ic_rec_map + IC_REC_KEY, ic_hash_priv_key, sizeof ic_hash_priv_key);
  ic_rec_at = IC_REC_HEADER;
  ic_rec_commit();
  ic_rec_set_mode(IC_REC_ON);
  atexit(ic_record_finish);
}

static void ic_rec_open(const char *program) {
  int fd = open(ic_rec_path, O_RDONLY | O_CLOEXEC);
  struct stat st;
  if (fd < 0 || fstat(fd, &st) != 0) ic_rec_cannot("replay", strerror(errno));
  if (!S_ISREG(st.st_mode) || st.st_size < (off_t)IC_REC_HEADER) ic_rec_cannot("replay", "not a recording");
  void *map = mmap(NULL, (size_t)st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
  if (map == MAP_FAILED) ic_rec_cannot("replay", strerror(errno));
  close(fd);
  ic_rec_map = map;
  ic_rec_cap = (uint64_t)st.st_size;
  if (memcmp(ic_rec_map, IC_REC_MAGIC, 8) != 0) ic_rec_cannot("replay", "not a recording");
  memcpy(&ic_rec_end, ic_rec_map + 8, sizeof ic_rec_end);
  if (ic_rec_end < IC_REC_HEADER || ic_rec_end > ic_rec_cap) ic_rec_cannot("replay", "the recording is damaged");
  if (strncmp((const char *)ic_rec_map + 16, program, IC_REC_ID - 1) != 0) {
    fprintf(stderr, "replay: the program has changed since this recording was made\n");
  }
  ic_hash_priv_key_make();
  memcpy(ic_hash_priv_key, ic_rec_map + IC_REC_KEY, sizeof ic_hash_priv_key);
  ic_rec_at = IC_REC_HEADER;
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

/* ------------------------------------------------------------------ the host functions */

void ic_record_seed(uint64_t state[4]) {
  if (ic_rec_mode == IC_REC_OFF) return;
  if (ic_rec_mode == IC_REC_REPLAY) {
    ic_rec_expect('S', NULL);
    memcpy(state, ic_rec_take(32), 32);
    return;
  }
  ic_rec_byte('S');
  ic_rec_bytes(state, 32);
  ic_rec_done();
}

bool ic_read_line(ic_str *out) {
  if (ic_rec_mode == IC_REC_REPLAY) {
    ic_rec_expect('I', NULL);
    if (!ic_rec_take_bool()) return false;
    *out = ic_rec_take_str();
    return true;
  }
  bool ok = ic_host_read_line(out);
  if (ic_rec_mode == IC_REC_ON) {
    ic_rec_byte('I');
    ic_rec_byte(ok);
    if (ok) ic_rec_str(*out);
    ic_rec_done();
  }
  return ok;
}

ic_list ic_env_args(void) {
  if (ic_rec_mode == IC_REC_REPLAY) {
    ic_rec_expect('A', NULL);
    return ic_rec_take_strs();
  }
  ic_list l = ic_host_env_args();
  if (ic_rec_mode == IC_REC_ON) {
    ic_rec_byte('A');
    ic_rec_strs(l);
    ic_rec_done();
  }
  return l;
}

bool ic_env_get(ic_str name, ic_str *out) {
  if (ic_rec_mode == IC_REC_REPLAY) {
    ic_rec_expect('G', &name);
    if (!ic_rec_take_bool()) return false;
    *out = ic_rec_take_str();
    return true;
  }
  bool ok = ic_host_env_get(name, out);
  if (ic_rec_mode == IC_REC_ON) {
    ic_rec_byte('G');
    ic_rec_str(name);
    ic_rec_byte(ok);
    if (ok) ic_rec_str(*out);
    ic_rec_done();
  }
  return ok;
}

uint64_t ic_clock_now_ms(void) {
  if (ic_rec_mode == IC_REC_REPLAY) {
    ic_rec_expect('T', NULL);
    return ic_rec_take_num();
  }
  uint64_t ms = ic_host_clock_now_ms();
  if (ic_rec_mode == IC_REC_ON) {
    ic_rec_byte('T');
    ic_rec_num(ms);
    ic_rec_done();
  }
  return ms;
}

/* A yes/no question about a path. */
static bool ic_rec_ask(uint8_t tag, ic_str path, bool (*host)(ic_str)) {
  if (ic_rec_mode == IC_REC_REPLAY) {
    ic_rec_expect(tag, &path);
    return ic_rec_take_bool();
  }
  bool ok = host(path);
  if (ic_rec_mode == IC_REC_ON) {
    ic_rec_byte(tag);
    ic_rec_str(path);
    ic_rec_byte(ok);
    ic_rec_done();
  }
  return ok;
}

bool ic_fs_exists(ic_str path) { return ic_rec_ask('E', path, ic_host_fs_exists); }
bool ic_fs_is_dir(ic_str path) { return ic_rec_ask('F', path, ic_host_fs_is_dir); }
bool ic_fs_is_link(ic_str path) { return ic_rec_ask('K', path, ic_host_fs_is_link); }

bool ic_fs_read(ic_str path, ic_str *out, ic_str *reason) {
  if (ic_rec_mode == IC_REC_REPLAY) {
    ic_rec_expect('R', &path);
    if (ic_rec_take_bool()) {
      *out = ic_rec_take_str();
      return true;
    }
    ic_rec_take_reason(reason);
    return false;
  }
  bool ok = ic_host_fs_read(path, out, reason);
  if (ic_rec_mode == IC_REC_ON) {
    ic_rec_byte('R');
    ic_rec_str(path);
    ic_rec_byte(ok);
    ic_rec_str(ok ? *out : *reason);
    ic_rec_done();
  }
  return ok;
}

/* Fs.write, Fs.append and Fs.remove: a replay leaves the files alone and gives the old answer. */
static bool ic_rec_replay_change(uint8_t tag, ic_str path, ic_str *reason) {
  ic_rec_expect(tag, &path);
  if (ic_rec_take_bool()) return true;
  ic_rec_take_reason(reason);
  return false;
}

static void ic_rec_change(uint8_t tag, ic_str path, bool ok, ic_str reason) {
  ic_rec_byte(tag);
  ic_rec_str(path);
  ic_rec_byte(ok);
  if (!ok) ic_rec_str(reason);
  ic_rec_done();
}

bool ic_fs_write(ic_str path, ic_str data, bool append, ic_str *reason) {
  uint8_t tag = append ? 'P' : 'W';
  if (ic_rec_mode == IC_REC_REPLAY) return ic_rec_replay_change(tag, path, reason);
  bool ok = ic_host_fs_write(path, data, append, reason);
  if (ic_rec_mode == IC_REC_ON) ic_rec_change(tag, path, ok, *reason);
  return ok;
}

bool ic_fs_remove(ic_str path, ic_str *reason) {
  if (ic_rec_mode == IC_REC_REPLAY) return ic_rec_replay_change('D', path, reason);
  bool ok = ic_host_fs_remove(path, reason);
  if (ic_rec_mode == IC_REC_ON) ic_rec_change('D', path, ok, *reason);
  return ok;
}

bool ic_fs_list(ic_str path, ic_list *out, ic_str *reason) {
  if (ic_rec_mode == IC_REC_REPLAY) {
    ic_rec_expect('L', &path);
    if (ic_rec_take_bool()) {
      *out = ic_rec_take_strs();
      return true;
    }
    ic_rec_take_reason(reason);
    return false;
  }
  bool ok = ic_host_fs_list(path, out, reason);
  if (ic_rec_mode == IC_REC_ON) {
    ic_rec_byte('L');
    ic_rec_str(path);
    ic_rec_byte(ok);
    if (ok) ic_rec_strs(*out);
    else ic_rec_str(*reason);
    ic_rec_done();
  }
  return ok;
}

bool ic_net_send(ic_str url, ic_str method, ic_list headers, ic_str body, uint64_t timeout_ms, int64_t *status, ic_list *out,
                 ic_str *reason) {
  if (ic_rec_mode == IC_REC_OFF) return ic_host_net_send(url, method, headers, body, timeout_ms, status, out, reason);
  ic_str what = {0, 0, 0};
  ic_str_push(&what, method);
  ic_str_push_bytes(&what, " ", 1);
  ic_str_push(&what, url);
  bool ok;
  if (ic_rec_mode == IC_REC_REPLAY) {
    ic_rec_expect('N', &what);
    ok = ic_rec_take_bool();
    if (ok) {
      *status = (int64_t)ic_rec_take_num();
      *out = ic_rec_take_strs();
    } else {
      ic_rec_take_reason(reason);
    }
  } else {
    ok = ic_host_net_send(url, method, headers, body, timeout_ms, status, out, reason);
    ic_rec_byte('N');
    ic_rec_str(what);
    ic_rec_byte(ok);
    if (ok) {
      ic_rec_num((uint64_t)*status);
      ic_rec_strs(*out);
    } else {
      ic_rec_str(*reason);
    }
    ic_rec_done();
  }
  ic_free(what.ptr);
  return ok;
}
