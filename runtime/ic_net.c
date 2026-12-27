/* The host's `Net` (SPEC.md section 9): one HTTP request and its response.
 *
 * The work is done by the system's libcurl, which brings TLS and certificate checks with it. It is
 * loaded with dlopen at the first request, so building a program needs no curl or TLS headers and a
 * program that stays offline does not need the library. The few constants and types below are
 * libcurl's stable binary interface (version 4 of the library, since 2006).
 *
 * The checks at the top of ic_net_check decide what may be asked for at all: libcurl alone would also
 * read `file:` addresses, and a line break in a header would let a value add headers of its own.
 */
#define _GNU_SOURCE
#include "ic_record.h"
#include "ic_task.h"

#include <dlfcn.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define IC_NET_MAX ((uint64_t)64 << 20) /* bytes of headers and body together */
#define IC_NET_POLL_MS 50               /* how soon a cancelled task notices */

/* ------------------------------------------------------------------ libcurl */

enum {
  OPT_URL = 10002,
  OPT_ERRORBUFFER = 10010,
  OPT_POSTFIELDS = 10015,
  OPT_USERAGENT = 10018,
  OPT_HTTPHEADER = 10023,
  OPT_WRITEDATA = 10001,
  OPT_WRITEFUNCTION = 20011,
  OPT_HEADERDATA = 10029,
  OPT_HEADERFUNCTION = 20079,
  OPT_CUSTOMREQUEST = 10036,
  OPT_NOBODY = 44,
  OPT_POST = 47,
  OPT_CAINFO = 10065,
  OPT_HTTPGET = 80,
  OPT_NOSIGNAL = 99,
  OPT_TIMEOUT_MS = 155,
  OPT_PROTOCOLS = 181,
  OPT_SUPPRESS_CONNECT_HEADERS = 265,
  OPT_QUICK_EXIT = 322,
  OPT_POSTFIELDSIZE_LARGE = 30120,
  INFO_RESPONSE_CODE = 0x200002,
  PROTO_HTTP_HTTPS = 3,
  E_TIMEDOUT = 28,
  GLOBAL_DEFAULT = 3,
  MSG_DONE = 1
};

typedef struct {
  int msg;
  void *easy;
  union {
    void *whatever;
    int result;
  } data;
} ic_curl_msg;

static struct {
  bool ready;
  int (*global_init)(long);
  void *(*easy_init)(void);
  int (*easy_setopt)(void *, int, ...);
  int (*easy_getinfo)(void *, int, ...);
  void (*easy_cleanup)(void *);
  const char *(*easy_strerror)(int);
  void *(*multi_init)(void);
  int (*multi_add_handle)(void *, void *);
  int (*multi_remove_handle)(void *, void *);
  int (*multi_perform)(void *, int *);
  int (*multi_wait)(void *, void *, unsigned, int, int *);
  ic_curl_msg *(*multi_info_read)(void *, int *);
  int (*multi_cleanup)(void *);
  void *(*slist_append)(void *, const char *);
  void (*slist_free_all)(void *);
} curl;

static void ic_net_load(void) {
  static const char *const names[] = {"libcurl.so.4", "libcurl-gnutls.so.4", "libcurl.4.dylib", "/usr/lib/libcurl.4.dylib"};
  void *lib = NULL;
  for (size_t i = 0; lib == NULL && i < sizeof names / sizeof *names; i++) lib = dlopen(names[i], RTLD_NOW | RTLD_LOCAL);
  if (lib == NULL) return;
  const struct {
    const char *name;
    void *at;
  } want[] = {
      {"curl_global_init", &curl.global_init},
      {"curl_easy_init", &curl.easy_init},
      {"curl_easy_setopt", &curl.easy_setopt},
      {"curl_easy_getinfo", &curl.easy_getinfo},
      {"curl_easy_cleanup", &curl.easy_cleanup},
      {"curl_easy_strerror", &curl.easy_strerror},
      {"curl_multi_init", &curl.multi_init},
      {"curl_multi_add_handle", &curl.multi_add_handle},
      {"curl_multi_remove_handle", &curl.multi_remove_handle},
      {"curl_multi_perform", &curl.multi_perform},
      {"curl_multi_wait", &curl.multi_wait},
      {"curl_multi_info_read", &curl.multi_info_read},
      {"curl_multi_cleanup", &curl.multi_cleanup},
      {"curl_slist_append", &curl.slist_append},
      {"curl_slist_free_all", &curl.slist_free_all},
  };
  for (size_t i = 0; i < sizeof want / sizeof *want; i++) {
    void *f = dlsym(lib, want[i].name);
    if (f == NULL) return;
    memcpy(want[i].at, &f, sizeof f);
  }
  curl.ready = curl.global_init(GLOBAL_DEFAULT) == 0;
}

/* ------------------------------------------------------------------ checking the request */

static void ic_net_reason(ic_str *reason, const char *format, ...) {
  char text[400];
  va_list args;
  va_start(args, format);
  vsnprintf(text, sizeof text, format, args);
  va_end(args);
  reason->len = 0;
  uint64_t n = strlen(text);
  /* what libcurl reports may quote the server */
  ic_str_push_bytes(reason, text, ic_utf8_valid((const uint8_t *)text, n));
}

static uint8_t ic_net_lower(uint8_t c) { return c >= 'A' && c <= 'Z' ? (uint8_t)(c + 32) : c; }

/* Does `s` start with `word` (in lower case), in any letter case? */
static bool ic_net_starts(ic_str s, const char *word) {
  uint64_t n = strlen(word);
  if (s.len < n) return false;
  for (uint64_t i = 0; i < n; i++) {
    if (ic_net_lower(s.ptr[i]) != (uint8_t)word[i]) return false;
  }
  return true;
}

static bool ic_net_is(ic_str s, const char *word) { return s.len == strlen(word) && ic_net_starts(s, word); }

static bool ic_net_token(uint8_t c) {
  uint8_t l = ic_net_lower(c);
  return (l >= 'a' && l <= 'z') || (c >= '0' && c <= '9') || (c != 0 && strchr("!#$%&'*+-.^_`|~", c) != NULL);
}

/* What is wrong with the request, or NULL. */
static const char *ic_net_check(ic_str url, ic_str method, ic_list headers, ic_str body, uint64_t timeout_ms) {
  if (!ic_net_starts(url, "http://") && !ic_net_starts(url, "https://")) return "the address does not start with http:// or https://";
  for (uint64_t i = 0; i < url.len; i++) {
    if (url.ptr[i] <= ' ' || url.ptr[i] >= 0x7f) return "the address has a character that must be percent-encoded";
  }
  bool ok = method.len >= 1 && method.len <= 20 && !ic_net_is(method, "connect");
  for (uint64_t i = 0; ok && i < method.len; i++) ok = method.ptr[i] >= 'A' && method.ptr[i] <= 'Z';
  if (!ok) return "the method is not valid";
  if (body.len > 0 && ic_net_is(method, "head")) return "a HEAD request has no body";
  const ic_str *h = (const ic_str *)(const void *)headers.ptr;
  for (uint64_t i = 0; i < headers.len; i += 2) {
    ok = h[i].len > 0;
    for (uint64_t j = 0; ok && j < h[i].len; j++) ok = ic_net_token(h[i].ptr[j]);
    if (!ok) return "a header name is not valid";
    if (ic_net_is(h[i], "content-length") || ic_net_is(h[i], "transfer-encoding")) return "the length of the body cannot be set by a header";
    for (uint64_t j = 0; j < h[i + 1].len; j++) {
      uint8_t c = h[i + 1].ptr[j];
      if (c == '\r' || c == '\n' || c == 0) return "a header value has a line break or a NUL byte";
    }
  }
  if (timeout_ms == 0) return "the time limit is 0";
  return NULL;
}

/* ------------------------------------------------------------------ the response */

typedef struct {
  ic_list parts; /* name, value, .. */
  ic_str body;
  uint64_t bytes;
  bool too_long;
} ic_net_reply;

static void ic_net_drop_headers(ic_net_reply *r) {
  ic_str *s = (ic_str *)(void *)r->parts.ptr;
  for (uint64_t i = 0; i < r->parts.len; i++) ic_free(s[i].ptr);
  r->parts.len = 0;
}

static bool ic_net_fits(ic_net_reply *r, size_t n) {
  r->bytes += n;
  if (r->bytes > IC_NET_MAX) r->too_long = true;
  return !r->too_long;
}

static size_t ic_net_on_body(char *data, size_t one, size_t n, void *to) {
  ic_net_reply *r = to;
  (void)one; /* always 1 */
  if (!ic_net_fits(r, n)) return 0;
  ic_str_push_bytes(&r->body, data, n);
  return n;
}

static void ic_net_push(ic_net_reply *r, const uint8_t *p, uint64_t n, bool lower) {
  ic_str s = {0, 0, 0};
  while (n > 0) {
    uint64_t good = ic_utf8_valid(p, n);
    if (good > 0) ic_str_push_bytes(&s, (const char *)p, good);
    if (good == n) break;
    ic_str_push_bytes(&s, "\xEF\xBF\xBD", 3);
    p += good + 1;
    n -= good + 1;
  }
  for (uint64_t i = 0; lower && i < s.len; i++) s.ptr[i] = ic_net_lower(s.ptr[i]);
  ic_list_push(&r->parts, &s, sizeof s);
}

/* Called with one header line at a time, the status line and the empty last line included. */
static size_t ic_net_on_header(char *data, size_t one, size_t n, void *to) {
  ic_net_reply *r = to;
  const uint8_t *p = (const uint8_t *)data;
  (void)one;
  if (!ic_net_fits(r, n)) return 0;
  if (n >= 5 && memcmp(p, "HTTP/", 5) == 0) {
    ic_net_drop_headers(r); /* what came before belonged to an interim response such as 100 */
    return n;
  }
  const uint8_t *colon = memchr(p, ':', n);
  if (colon == NULL) return n;
  const uint8_t *v = colon + 1, *end = p + n;
  while (v < end && (*v == ' ' || *v == '\t')) v++;
  while (end > v && (end[-1] == '\r' || end[-1] == '\n' || end[-1] == ' ' || end[-1] == '\t')) end--;
  ic_net_push(r, p, (uint64_t)(colon - p), true);
  ic_net_push(r, v, (uint64_t)(end - v), false);
  return n;
}

/* ------------------------------------------------------------------ the request */

/* s as a C string, with `more` after it; the caller frees it. */
static char *ic_net_cstr(ic_str s, const char *between, ic_str more) {
  uint64_t n = strlen(between);
  char *c = ic_alloc((size_t)(s.len + n + more.len + 1));
  if (s.len) memcpy(c, s.ptr, (size_t)s.len);
  memcpy(c + s.len, between, (size_t)n);
  if (more.len) memcpy(c + s.len + n, more.ptr, (size_t)more.len);
  c[s.len + n + more.len] = 0;
  return c;
}

/* Runs the transfer; libcurl's error code, or -1 if the task was cancelled. */
static int ic_net_run(void *multi, void *easy) {
  int running = 1;
  if (curl.multi_add_handle(multi, easy) != 0) return 2;
  int result = 2;
  for (;;) {
    if (ic_task_was_cancelled()) {
      result = -1;
      break;
    }
    if (curl.multi_perform(multi, &running) != 0) break;
    if (running == 0) {
      int left;
      for (ic_curl_msg *m; (m = curl.multi_info_read(multi, &left)) != NULL;) {
        if (m->msg == MSG_DONE) result = m->data.result;
      }
      break;
    }
    int ready = 0;
    if (curl.multi_wait(multi, NULL, 0, IC_NET_POLL_MS, &ready) != 0) break;
    if (ready == 0) (void)ic_sleep_ms(1); /* before the first socket exists, multi_wait does not wait */
  }
  curl.multi_remove_handle(multi, easy);
  return result;
}

bool ic_host_net_send(ic_str url, ic_str method, ic_list headers, ic_str body, uint64_t timeout_ms, int64_t *status,
                      ic_list *out, ic_str *reason) {
  static pthread_once_t once = PTHREAD_ONCE_INIT;
  const char *wrong = ic_net_check(url, method, headers, body, timeout_ms);
  if (wrong != NULL) {
    ic_net_reason(reason, "%s", wrong);
    return false;
  }
  fflush(stdout);
  pthread_once(&once, ic_net_load);
  if (!curl.ready) {
    ic_net_reason(reason, "requests need the library libcurl, which is not installed (package `libcurl4` on Debian and Ubuntu)");
    return false;
  }
  void *multi = curl.multi_init(), *easy = curl.easy_init();
  if (multi == NULL || easy == NULL) {
    if (multi != NULL) curl.multi_cleanup(multi);
    if (easy != NULL) curl.easy_cleanup(easy);
    ic_net_reason(reason, "libcurl cannot start");
    return false;
  }

  const ic_str none = {0, 0, 0};
  char error[256] = {0}; /* CURL_ERROR_SIZE */
  ic_net_reply reply = {{0, 0, 0}, {0, 0, 0}, 0, false};
  char *c_url = ic_net_cstr(url, "", none), *c_method = ic_net_cstr(method, "", none);
  void *list = NULL;
  bool typed = false, ok = true;
  const ic_str *h = (const ic_str *)(const void *)headers.ptr;
  for (uint64_t i = 0; i < headers.len; i += 2) {
    typed = typed || ic_net_is(h[i], "content-type");
    /* to libcurl "Name:" means "leave this header out" and "Name;" one without a value */
    bool blank = true;
    for (uint64_t j = 0; blank && j < h[i + 1].len; j++) blank = h[i + 1].ptr[j] == ' ' || h[i + 1].ptr[j] == '\t';
    char *line = ic_net_cstr(h[i], blank ? ";" : ": ", blank ? none : h[i + 1]);
    void *longer = curl.slist_append(list, line);
    ic_free(line);
    if (longer == NULL) ok = false;
    else list = longer;
  }
  if (!typed) { /* libcurl would call every body a web form */
    void *longer = curl.slist_append(list, "Content-Type:");
    if (longer == NULL) ok = false;
    else list = longer;
  }

#define SET(option, value) (ok = ok && curl.easy_setopt(easy, option, value) == 0)
  SET(OPT_URL, c_url);
  SET(OPT_PROTOCOLS, (long)PROTO_HTTP_HTTPS);
  SET(OPT_NOSIGNAL, 1L);
  SET(OPT_TIMEOUT_MS, (long)(timeout_ms > INT32_MAX ? INT32_MAX : timeout_ms));
  SET(OPT_ERRORBUFFER, error);
  SET(OPT_USERAGENT, "ichor");
  SET(OPT_HTTPHEADER, list);
  SET(OPT_WRITEFUNCTION, ic_net_on_body);
  SET(OPT_WRITEDATA, &reply);
  SET(OPT_HEADERFUNCTION, ic_net_on_header);
  SET(OPT_HEADERDATA, &reply);
  const char *authorities = getenv("SSL_CERT_FILE");
  if (authorities != NULL && authorities[0] != 0) SET(OPT_CAINFO, authorities);
  if (ic_net_is(method, "head")) {
    SET(OPT_NOBODY, 1L);
  } else if (body.len > 0 || ic_net_is(method, "post") || ic_net_is(method, "put") || ic_net_is(method, "patch")) {
    SET(OPT_POST, 1L);
    SET(OPT_POSTFIELDSIZE_LARGE, (int64_t)body.len);
    SET(OPT_POSTFIELDS, body.len > 0 ? (const char *)body.ptr : "");
    SET(OPT_CUSTOMREQUEST, c_method);
  } else {
    SET(OPT_HTTPGET, 1L);
    SET(OPT_CUSTOMREQUEST, c_method);
  }
#undef SET
  /* only in newer versions: without the second, a time limit that ends during a name lookup is
   * reported when the lookup is over */
  curl.easy_setopt(easy, OPT_SUPPRESS_CONNECT_HEADERS, 1L);
  curl.easy_setopt(easy, OPT_QUICK_EXIT, 1L);

  /* a connection closed by the other side must not end the program with SIGPIPE */
  sigset_t pipe_only, before, pending;
  sigemptyset(&pipe_only);
  sigaddset(&pipe_only, SIGPIPE);
  sigpending(&pending);
  bool had = sigismember(&pending, SIGPIPE) == 1;
  pthread_sigmask(SIG_BLOCK, &pipe_only, &before);

  int result = ok ? ic_net_run(multi, easy) : 2;
  long code = 0;
  if (result == 0) curl.easy_getinfo(easy, INFO_RESPONSE_CODE, &code);
  curl.easy_cleanup(easy);
  curl.multi_cleanup(multi);

  sigpending(&pending);
  if (!had && sigismember(&pending, SIGPIPE) == 1) {
    int got;
    sigwait(&pipe_only, &got);
  }
  pthread_sigmask(SIG_SETMASK, &before, NULL);
  curl.slist_free_all(list);
  ic_free(c_url);
  ic_free(c_method);

  if (reply.too_long) ic_net_reason(reason, "the response is longer than %d MiB", (int)(IC_NET_MAX >> 20));
  else if (result == -1) ic_net_reason(reason, "cancelled");
  else if (result == E_TIMEDOUT) ic_net_reason(reason, "no complete response within %llu ms", (unsigned long long)timeout_ms);
  else if (result != 0) ic_net_reason(reason, "%s", error[0] != 0 ? error : curl.easy_strerror(result));
  else if (ic_utf8_valid(reply.body.ptr, reply.body.len) != reply.body.len) ic_net_reason(reason, "the response is not valid UTF-8");
  else {
    ic_list_push(&reply.parts, &reply.body, sizeof reply.body);
    *status = code;
    *out = reply.parts;
    return true;
  }
  ic_net_drop_headers(&reply);
  ic_free(reply.parts.ptr);
  ic_free(reply.body.ptr);
  return false;
}
