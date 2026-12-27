/*
 * ic_step.h -- steps and frames, for `ichor replay --trace` and `--step` (SPEC.md section 13, design/step-back.md).
 *
 * In a program built for it, each function of the program has a frame on the C stack and each step counts.
 * For `--trace`, ic_step.c keeps the last calls and prints them when the program ends, however it ends. For `--step`
 * the program runs up to a step, describes the variables of a frame, and ends there.
 *
 * Without IC_STEPPING the functions that the runtime calls are empty and the compiler drops them.
 */
#ifndef IC_STEP_H
#define IC_STEP_H

#include <stddef.h>
#include <stdint.h>

/* ---- for generated code. The program has one thread: programs with tasks are refused. */

/* How the values of a type lie in memory: enough to print one without running any code of the program. */
typedef struct ic_type ic_type;
typedef struct ic_member {
  const char *name; /* "0", "1" in a tuple */
  size_t at;        /* its offset in the whole value */
  const ic_type *type;
} ic_member;
typedef struct ic_variant {
  const char *name;
  uint32_t shape; /* IC_SHAPE_..: how it is written */
  uint32_t count;
  const ic_member *members;
} ic_variant;
enum { IC_SHAPE_UNIT, IC_SHAPE_TUPLE, IC_SHAPE_STRUCT };
typedef enum ic_kind {
  IC_KIND_OPAQUE, /* only its name is shown */
  IC_KIND_INT, IC_KIND_UINT, IC_KIND_FLOAT, IC_KIND_BOOL, IC_KIND_CHAR, IC_KIND_STR, IC_KIND_UNIT,
  IC_KIND_LIST, IC_KIND_MAP, IC_KIND_SET, IC_KIND_BOX, /* of `a`, a map to `b` */
  IC_KIND_TUPLE, IC_KIND_STRUCT, IC_KIND_ENUM
} ic_kind;
struct ic_type {
  ic_kind kind;
  size_t size;
  const char *name;
  const ic_type *a, *b;
  uint32_t count;
  const ic_member *members;
  const ic_variant *variants; /* in the order of their tags */
};

/* A variable that can be seen from a step: its address is in the slot `at` of the frame. A variable that owns
 * memory has a flag, false after its value was moved away; the address of that is in the slot `live` (else -1). */
typedef struct ic_var {
  const char *name;
  const ic_type *type;
  int32_t at, live;
} ic_var;

/* A place where steps begin. */
typedef struct ic_site {
  const char *where; /* "file:line" */
  uint32_t count;
  const ic_var *vars; /* innermost first */
} ic_site;

typedef struct ic_frame ic_frame;
struct ic_frame {
  ic_frame *caller;         /* the next function out that has steps */
  const char *name;
  const ic_site *at;        /* the step it is in; NULL before the first */
  uint64_t depth;           /* 0 for main */
  uint64_t step;            /* the number of that step */
  void *const *slots;       /* the addresses of its variables and their flags, set where each is declared */
  uint64_t born;            /* the steps that had begun when it was called */
};

/* How many steps have begun. */
extern uint64_t ic_steps;
extern ic_frame *ic_top;
/* The step before which ic_step_stop is called; 0 for none. */
extern uint64_t ic_stop;
/* `next` waits for a step of this frame, and `last` looks at a variable of it. */
extern ic_frame *ic_watch;

/* Before anything is replayed. The variables ICHOR_TRACE and ICHOR_STEP say what to do (ic_step.c). */
void ic_step_init(void);
/* A function has been called: its frame is complete, and it is the top one. */
void ic_step_enter(const ic_frame *f);
void ic_step_stop(void);
/* While there is an `ic_watch`: the top frame `f` ends. */
void ic_step_left(const ic_frame *f);

static inline void ic_step_leave(ic_frame *f) {
  if (ic_watch) ic_step_left(f);
  ic_top = f->caller;
}

#define IC_FRAME(name, slots)                                                                                       \
  void *ic_v[slots];                                                                                                \
  __attribute__((cleanup(ic_step_leave))) ic_frame ic_fr = {ic_top, name, NULL, ic_top ? ic_top->depth + 1 : 0,     \
                                                            0, ic_v, ic_steps};                                             \
  ic_top = &ic_fr;                                                                                                  \
  ic_step_enter(&ic_fr)
#define IC_AT(site) ((void)(ic_fr.at = &(site)))
#define IC_STEP(site)                                                                                               \
  (IC_AT(site), ++ic_steps == ic_stop ? ic_step_stop() : (void)0, (void)(ic_fr.step = ic_steps))
/* First in each round of a loop. Ctrl-C can ask for the step at any moment, so the C compiler must not
 * move the counting out of a loop. */
#define IC_ROUND() __asm__ volatile("" : "+m"(ic_steps), "+m"(ic_fr.at))

/* A value that the runtime or the standard library is changing while code of the program can run (the comparison of
 * `sort_by`, a hand-written `Hash`). It may be half done, so it is not shown. */
typedef struct ic_busy ic_busy;
struct ic_busy {
  const void *at;
  size_t size;
  const ic_busy *outer;
};
extern const ic_busy *ic_busy_top;
static inline void ic_busy_end(ic_busy *b) { ic_busy_top = b->outer; }
#define IC_BUSY(var, place, size)                                                                                   \
  __attribute__((cleanup(ic_busy_end))) ic_busy var = {place, size, ic_busy_top};                                   \
  ic_busy_top = &var

/* ---- for the runtime */

#ifdef IC_STEPPING

/* The host was asked `name(key)`. The answer is `word`, then the text in quotes; each may be NULL. */
void ic_step_answer(const char *name, const uint8_t *key, uint64_t key_len, const char *word, const uint8_t *text,
                    uint64_t text_len);
/* Why the program is about to end: `what` and then the first line of the text. `loc` may be NULL. */
void ic_step_ends(const char *what, const uint8_t *text, uint64_t len, const char *loc);
void ic_step_exits(int32_t code);
/* Prints the trace, or says how far `--step` got, once. It happens by itself at `exit`; a signal handler that calls `_exit` calls it. */
void ic_step_report(void);

#else

static inline void ic_step_answer(const char *name, const uint8_t *key, uint64_t key_len, const char *word,
                                  const uint8_t *text, uint64_t text_len) {
  (void)name, (void)key, (void)key_len, (void)word, (void)text, (void)text_len;
}
static inline void ic_step_ends(const char *what, const uint8_t *text, uint64_t len, const char *loc) {
  (void)what, (void)text, (void)len, (void)loc;
}
static inline void ic_step_exits(int32_t code) { (void)code; }
static inline void ic_step_report(void) {}

#endif
#endif /* IC_STEP_H */
