/*
 * ic_order.h -- the order in which tasks touch what they share, for recording and replaying a
 * program with tasks (design/replay-tasks.md). ic_record.c implements it.
 *
 * Every operation whose order matters is an event. A recording lists the events in the order they
 * happened; a replay lets each task go on only when the next event in the list is its own. If the source has changed
 * since the recording, output may differ and nothing else.
 *
 * Without IC_RECORDABLE all of this is empty and the compiler drops it.
 */
#ifndef IC_ORDER_H
#define IC_ORDER_H

#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>

typedef struct ic_order_task ic_order_task;

/* ic_rt.c: reports a stack overflow and ends the process. */
_Noreturn void ic_stack_overflow_exit(void);

#ifdef IC_RECORDABLE

/* Must the calling thread's operations be ordered? Not while `main` is the only task. */
bool ic_order_on(void);
/* The same, and a recording is being played back. */
bool ic_order_replaying(void);

/* A task: `ic_order_spawn` before its thread is created, `ic_order_enter` first on that thread,
 * `ic_order_leave` last on it, `ic_order_join` before it is joined and `ic_order_joined` after, by the task that
 * spawned it. */
ic_order_task *ic_order_spawn(void);
void ic_order_enter(ic_order_task *t);
void ic_order_leave(void);
void ic_order_join(ic_order_task *t);
void ic_order_joined(ic_order_task *t);

/* First in an operation that uses `ic_order_note` or `ic_order_take`: if the stack is about to end, it ends here and not
 * in the middle, where a recording and its replay would differ. */
void ic_order_ready(void);

/* Recording: the calling task did `tag`. Call it while whatever orders the operation is held. */
void ic_order_note(char tag);

/* Replay: waits for the calling task's turn, which must be one of `tags`, and returns which. The
 * turn lasts until `ic_order_pass`. */
char ic_order_take(const char *tags);
void ic_order_pass(void);

/* Replay, between these two: takes the lock that the event `tag` is about. */
void ic_order_lock(pthread_mutex_t *mu, char tag);

/* An operation that nothing else orders goes between these two, in a recording and in a replay. */
void ic_order_begin(char tag);
void ic_order_end(void);
/* The same as `ic_order_begin`, for output. The text is in two parts; what may change with the line number is left out. */
void ic_order_output(const void *a, uint64_t a_len, const void *b, uint64_t b_len);

/* `cancelled()`: `now` is whether the task has been cancelled. Returns what the program is told. */
bool ic_order_cancelled(bool now);

/* The process is about to end: P panic, E exit, S stack overflow, M out of memory, N the end of `main`.
 * Does nothing in a program that never started a task.
 * When it returns no other task will perform an event any more. Safe in a signal handler. */
void ic_order_last(char kind);

/* Replay: the operation is impossible in the state the recording leads to. Does not return. */
_Noreturn void ic_order_impossible(const char *what);

#else

static inline bool ic_order_on(void) { return false; }
static inline bool ic_order_replaying(void) { return false; }
static inline ic_order_task *ic_order_spawn(void) { return 0; }
static inline void ic_order_enter(ic_order_task *t) { (void)t; }
static inline void ic_order_leave(void) {}
static inline void ic_order_join(ic_order_task *t) { (void)t; }
static inline void ic_order_joined(ic_order_task *t) { (void)t; }
static inline void ic_order_ready(void) {}
static inline void ic_order_note(char tag) { (void)tag; }
static inline char ic_order_take(const char *tags) { return tags[0]; }
static inline void ic_order_pass(void) {}
static inline void ic_order_lock(pthread_mutex_t *mu, char tag) {
  (void)tag;
  pthread_mutex_lock(mu);
}
static inline void ic_order_begin(char tag) { (void)tag; }
static inline void ic_order_output(const void *a, uint64_t a_len, const void *b, uint64_t b_len) {
  (void)a, (void)a_len, (void)b, (void)b_len;
}
static inline void ic_order_end(void) {}
static inline bool ic_order_cancelled(bool now) { return now; }
static inline void ic_order_last(char kind) { (void)kind; }
static inline void ic_order_impossible(const char *what) { (void)what; }

#endif
#endif /* IC_ORDER_H */
