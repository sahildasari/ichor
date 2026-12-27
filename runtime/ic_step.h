/*
 * ic_step.h -- steps, frames and the trace of `ichor replay --trace` (SPEC.md section 13, design/step-back.md).
 *
 * In a program built for it, each function of the program has a frame on the C stack and each step counts.
 * ic_step.c keeps the last calls and prints them when the program ends, however it ends.
 *
 * Without IC_STEPPING the functions that the runtime calls are empty and the compiler drops them.
 */
#ifndef IC_STEP_H
#define IC_STEP_H

#include <stddef.h>
#include <stdint.h>

/* ---- for generated code. The program has one thread: programs with tasks are refused. */

typedef struct ic_frame ic_frame;
struct ic_frame {
  ic_frame *caller;         /* the next function out that has steps */
  const char *name;
  const char *at;           /* the step it is in, "file:line"; NULL before the first */
  uint64_t depth;           /* 0 for main */
};

/* How many steps have begun. */
extern uint64_t ic_steps;
extern ic_frame *ic_top;

/* Before anything is replayed. The variable ICHOR_TRACE says how many lines to keep. */
void ic_step_init(void);
/* A function has been called: its frame is complete, and it is the top one. */
void ic_step_enter(const ic_frame *f);

static inline void ic_step_leave(ic_frame *f) { ic_top = f->caller; }

#define IC_FRAME(name)                                                                                              \
  __attribute__((cleanup(ic_step_leave))) ic_frame ic_fr = {ic_top, name, NULL, ic_top ? ic_top->depth + 1 : 0};    \
  ic_top = &ic_fr;                                                                                                  \
  ic_step_enter(&ic_fr)
#define IC_AT(where) ((void)(ic_fr.at = (where)))
#define IC_STEP(where) (IC_AT(where), (void)ic_steps++)
/* First in each round of a loop. Ctrl-C can ask for the step at any moment, so the C compiler must not
 * move the counting out of a loop. */
#define IC_ROUND() __asm__ volatile("" : "+m"(ic_steps), "+m"(ic_fr.at))

/* ---- for the runtime */

#ifdef IC_STEPPING

/* The host was asked `name(key)`. The answer is `word`, then the text in quotes; each may be NULL. */
void ic_step_answer(const char *name, const uint8_t *key, uint64_t key_len, const char *word, const uint8_t *text,
                    uint64_t text_len);
/* Why the program is about to end: `what` and then the first line of the text. `loc` may be NULL. */
void ic_step_ends(const char *what, const uint8_t *text, uint64_t len, const char *loc);
void ic_step_exits(int32_t code);
/* Prints the trace, once. It happens by itself at `exit`; a signal handler that calls `_exit` calls it. */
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
