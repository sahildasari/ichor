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

#include <pthread.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* ---- for generated code */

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

/* A value that must not be read now, see IC_BUSY. */
typedef struct ic_busy ic_busy;
struct ic_busy {
  const void *at;
  size_t size;
  const ic_busy *outer;
  bool shared; /* only while this task has others running: they may change it at any moment */
};

typedef struct ic_step_line ic_step_line;
/* The last lines of a trace; line k of all that were made is at k % max. */
typedef struct ic_ring {
  ic_step_line *lines;
  uint64_t cap, max;
  volatile uint64_t made;
} ic_ring;

/* What is known of one task. Its own thread changes it. Another thread reads only what it published at its last event (that
 * thread has the turn then, see ic_order.h), or all of it once the task has ended or waits for good. */
typedef struct ic_track ic_track;
struct ic_track {
  uint64_t steps;      /* how many have begun */
  ic_frame *top;
  uint64_t stop;       /* the step before which ic_step_stop is called; 0 for none */
  ic_frame *watch;     /* `next` waits for a step of this frame, and `last` looks at a variable of it */
  const ic_busy *busy;
  uint32_t number;     /* 0 is main */
  uint32_t running;    /* tasks that it started and has not joined */
  uint64_t joins;      /* tasks that it has joined */
  ic_ring lines;
  /* only for Ctrl-C, whose handler may run on any thread: */
  pthread_t thread;
  int runs;            /* its thread runs, and does not wait for another task */
  /* published at its last event: */
  uint64_t sure, sure_joins; /* `steps` and `joins` by then */
  const char *at_name; /* the function that it was in; NULL if its body had ended */
  const ic_site *at;
  /* set by the task that started it: */
  ic_track *parent;
  const char *by_name; /* the function, or NULL */
  const ic_site *by_at;
  _Atomic uint64_t join_no; /* the parent's `joins` with this one; 0 until then */
  ic_track *_Atomic next;   /* by number */
  bool ended;          /* its body has, and its lines are gone */
  bool done;           /* for the report: it is certain that it had ended */
};
extern ic_track ic_main_track;
extern _Thread_local ic_track *ic_my_track;
/* The generated code of a program without tasks finds everything at a fixed address. */
#ifdef IC_STEP_ALONE
#define ic_me (&ic_main_track)
#else
#define ic_me ic_my_track
#endif

/* Before anything is replayed. The variables ICHOR_TRACE and ICHOR_STEP say what to do (ic_step.c). */
void ic_step_init(void);
/* A function has been called: its frame is complete, and it is the top one. */
void ic_step_enter(const ic_frame *f);
void ic_step_stop(void);
/* While there is an `ic_watch`: the top frame `f` ends. */
void ic_step_left(const ic_frame *f);

static inline void ic_step_leave(ic_frame *f) {
  if (ic_me->watch) ic_step_left(f);
  ic_me->top = f->caller;
}

#define IC_FRAME(name, slots)                                                                                       \
  void *ic_v[slots];                                                                                                \
  __attribute__((cleanup(ic_step_leave))) ic_frame ic_fr = {                                                        \
      ic_me->top, name, NULL, ic_me->top ? ic_me->top->depth + 1 : 0, 0, ic_v, ic_me->steps};                       \
  ic_me->top = &ic_fr;                                                                                              \
  ic_step_enter(&ic_fr)
#define IC_AT(site) ((void)(ic_fr.at = &(site)))
#define IC_STEP(site)                                                                                               \
  (IC_AT(site), ++ic_me->steps == ic_me->stop ? ic_step_stop() : (void)0, (void)(ic_fr.step = ic_me->steps))
/* First in each round of a loop. Ctrl-C can ask for the step at any moment, so the C compiler must not
 * move the counting out of a loop. */
#define IC_ROUND() __asm__ volatile("" : "+m"(ic_me->steps), "+m"(ic_fr.at))

/* A value that the runtime or the standard library is changing while code of the program can run (the comparison of
 * `sort_by`, a hand-written `Hash`). It may be half done, so it is not shown. IC_SHARED: a handler, which tasks can use. */
static inline void ic_busy_end(ic_busy *b) { ic_me->busy = b->outer; }
#define IC_BUSY_AS(var, place, size, shared)                                                                        \
  __attribute__((cleanup(ic_busy_end))) ic_busy var = {place, size, ic_me->busy, shared};                           \
  ic_me->busy = &var
#define IC_BUSY(var, place, size) IC_BUSY_AS(var, place, size, false)
#define IC_SHARED(var, place, size) IC_BUSY_AS(var, place, size, true)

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

/* Tasks. ic_record.c calls these on the thread of the task that they are about, but for the first and the fourth, which the
 * parent calls. In `ic_step_spawn` and `ic_step_event` it has the turn. */
ic_track *ic_step_spawn(uint32_t number);
void ic_step_task_begins(ic_track *t); /* NULL if nothing is replayed */
void ic_step_task_ends(void);
void ic_step_joined(ic_track *t);
void ic_step_event(void);
/* The calling task waits for something that another one has to do, or no longer does. */
void ic_step_waits(bool yes);
/* No task will perform an event any more: task `ender` ends the program or the replay. `all_wait`: every other one waits or has ended. */
void ic_step_over(uint32_t ender, bool all_wait);
/* For ic_task.c: how large the stack of a task should be, 0 for the usual size. */
size_t ic_step_task_stack(void);
/* In ic_record.c: waits until the next event is the calling task's. If it has none, the run ends in ic_step_over. */
void ic_order_await(void);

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
static inline ic_track *ic_step_spawn(uint32_t number) { return (void)number, (ic_track *)0; }
static inline void ic_step_task_begins(ic_track *t) { (void)t; }
static inline void ic_step_task_ends(void) {}
static inline void ic_step_joined(ic_track *t) { (void)t; }
static inline void ic_step_event(void) {}
static inline void ic_step_waits(bool yes) { (void)yes; }
static inline void ic_step_over(uint32_t ender, bool all_wait) { (void)ender, (void)all_wait; }
static inline size_t ic_step_task_stack(void) { return 0; }

#endif
#endif /* IC_STEP_H */
