/*
 * ic_task.h -- the runtime behind Ichor's structured concurrency (SPEC.md section 11).
 *
 * Tasks are OS threads (pthreads).  This file is self-contained: it does not depend on the
 * core runtime (ic_rt.*).  Everything below is thread-safe unless a comment says otherwise.
 *
 * ============================================================================================
 *  BUILD CONFIGURATION (affects ic_task.c only)
 * ============================================================================================
 *
 *   IC_MALLOC(n)  IC_REALLOC(p, n)  IC_FREE(p)   allocation; default malloc / realloc / free.
 *                                                A NULL result is reported with IC_PANIC.
 *   IC_PANIC(msg)                                fatal misuse; `msg` is a NUL-terminated C
 *                                                string.  Must not return.  Default: print
 *                                                "panic: <msg>\n" to stderr and exit(70).
 *   IC_TASK_CONFIG                               if defined, ic_task.c does
 *                                                `#include IC_TASK_CONFIG` before anything
 *                                                else, so the macros above can be routed to
 *                                                the core runtime, e.g.
 *                                                    gcc -DIC_TASK_CONFIG='"ic_rt.h"' ...
 *   IC_TASK_STACK_SIZE                           if defined, stack size in bytes of every task
 *                                                thread (default: the platform default).
 *
 * Link with -pthread.  ic_task.c defines _POSIX_C_SOURCE 200809L for itself; this header only
 * needs <stddef.h>, <stdint.h> and <pthread.h>.
 *
 * ============================================================================================
 *  1. TASKS, GROUPS, CANCELLATION
 * ============================================================================================
 *
 * A *group* owns a set of tasks.  A task is one thread running `fn(arg)`.  The thread that
 * initialises a group is its *owner*; a group whose owner is itself a task is that task's
 * *child group*.  This gives a tree:  task -> child groups -> tasks -> child groups -> ...
 *
 *     ic_group g;                        // on the owner's stack; never copy or move it
 *     ic_group_init(&g);
 *     ic_group_spawn(&g, body_1, env_1); // body_1(env_1) starts running on a new thread
 *     ic_group_spawn(&g, body_2, env_2);
 *     ...                                // the owner runs the rest of the `group { }` block
 *     ic_group_wait(&g);                 // on EVERY exit path of the block
 *
 *   void ic_group_init(ic_group *g)
 *       Makes `g` an empty group owned by the calling thread.  If the calling thread is a task
 *       that is already cancelled, the group starts out cancelled.
 *
 *   void ic_group_spawn(ic_group *g, ic_task_fn fn, void *arg)
 *       Starts a task that belongs to `g`.  May be called by the owner and by any task that
 *       belongs to `g` (directly or through nested groups) -- i.e. by anything that is known
 *       to run before ic_group_wait(g) returns.  If `g` is cancelled the task still runs, but
 *       it starts out cancelled.  `arg` is passed through untouched; the task function owns
 *       whatever it points to (free the closure environment at the end of `fn`).  Failure to
 *       create a thread is a panic.
 *
 *   void ic_group_wait(ic_group *g)
 *       Joins every task of `g`, including tasks spawned into `g` while waiting, then tears
 *       the group down.  Must be called by the owner thread.  It is NOT interrupted by
 *       cancellation of the caller: a task never outlives its group.  (A cancelled caller's
 *       cancellation has already been passed down to `g`, so cooperative tasks finish
 *       promptly.)  Calling it again on a group that was already waited is a no-op; to reuse
 *       the storage call ic_group_init again.  A task function must wait every group it
 *       initialised before it returns.
 *
 *   void ic_group_cancel(ic_group *g)
 *       Cancels the group: sets the cancelled flag of every task currently in `g`, wakes each
 *       of them if it is blocked in a cancellation-aware wait (section 3 and 4), and makes
 *       every task spawned into `g` later start cancelled.  Cancellation propagates downwards:
 *       every child group of a cancelled task is cancelled too, recursively, as are groups a
 *       cancelled task initialises afterwards.  Idempotent, never blocks on task code, may be
 *       called by the owner and by any task inside `g` (the same threads that may spawn).
 *       A no-op on a group that was already waited.
 *       Cancellation is cooperative and permanent: nothing is killed, the flag is never reset.
 *
 *   bool ic_task_cancelled(void)
 *       Whether the calling task has been cancelled.  This is the builtin `cancelled()`.
 *       Always false on a thread that was not started by ic_group_spawn / ic_gather /
 *       ic_first (the main thread is never cancelled).  One thread-local read plus one
 *       atomic load.
 *
 * ============================================================================================
 *  2. gather AND first
 * ============================================================================================
 *
 * A *thunk* is `int fn(void *env)`.  The code generator writes one thunk per expression of a
 * `gather { ... }` / `first { ... }`; the thunk evaluates its expression and stores the result
 * through `env` into storage that the caller provides (typically one stack slot per thunk,
 * plus the captured variables).  The runtime never looks at `env`.
 *
 * In both helpers EVERY thunk runs to completion, each in its own task, before the helper
 * returns -- cancellation only asks the others to hurry up.  So after the call every slot has
 * been written by its thunk, and the caller is responsible for dropping the slots it does not
 * use.  Inside a thunk ic_task_cancelled() answers for that thunk's own task.  If the calling
 * task is cancelled, all thunks are cancelled (they are in a child group of the caller).
 * The `thunks` array is only read and only during the call.
 *
 *   ptrdiff_t ic_gather(const ic_thunk *thunks, size_t n)
 *       Runs the n thunks concurrently and waits for all of them.  A thunk returns 0 for
 *       success and non-zero for failure (the Ichor expression raised).  When a thunk fails,
 *       the remaining ones are cancelled; all are still awaited.  Returns IC_GATHER_OK (-1) if
 *       every thunk returned 0, otherwise the index of the thunk that failed FIRST IN TIME
 *       (later failures -- usually `Closed` caused by the cancellation -- are ignored; their
 *       slots still hold whatever those thunks wrote).  n == 0 returns IC_GATHER_OK.
 *
 *   size_t ic_first(const ic_thunk *thunks, size_t n)
 *       Runs the n thunks concurrently.  The first thunk to return wins: the others are
 *       cancelled and awaited.  Returns the winner's index.  The thunks' return values are
 *       ignored.  n == 0 is a panic.
 *
 * ============================================================================================
 *  3. CANCELLATION-AWARE SLEEP
 * ============================================================================================
 *
 *   bool ic_sleep_ms(uint64_t ms)
 *       Blocks the calling thread for `ms` milliseconds (monotonic clock).  Returns false
 *       after sleeping the full time.  Returns true -- early -- as soon as the calling task is
 *       cancelled; if it is already cancelled on entry it returns true without sleeping.
 *       On a non-task thread it is a plain sleep and returns false.
 *
 * ============================================================================================
 *  4. CHANNELS
 * ============================================================================================
 *
 * `ic_chan` is a multi-producer multi-consumer FIFO of fixed-size elements, used through
 * reference-counted handles (`ic_chan *`).  Elements are moved in and out with memcpy, so an
 * element type must be relocatable and need no more than max_align_t alignment.
 * elem_size == 0 is allowed (the channel then only counts).
 *
 *   ic_chan *ic_chan_new(size_t elem_size, size_t capacity, ic_drop_fn drop)
 *       New open channel with one reference.  capacity == 0 means unbounded (send never
 *       blocks); otherwise at most `capacity` elements are queued and send blocks while the
 *       channel is full.  `drop` may be NULL; see ic_chan_release.
 *
 *   ic_chan *ic_chan_retain(ic_chan *c)      // `clone()`: +1 reference, returns `c`
 *   void     ic_chan_release(ic_chan *c)     // drop of a handle: -1 reference
 *       When the last reference is released the channel is freed; each element still queued
 *       is first passed to `drop` (a pointer to the element inside the queue; `drop` must
 *       destroy the value in place and must not free the pointer itself), oldest first.
 *       For elem_size == 0 the pointer is some valid non-NULL address.
 *       Releasing does NOT close the channel -- close is explicit.  A thread may only use a
 *       handle while somebody keeps that reference alive.
 *
 *   int ic_chan_send(ic_chan *c, const void *elem)
 *       Moves *elem (elem_size bytes) into the queue.  Returns
 *         IC_CHAN_OK      the element now belongs to the channel; the caller must not drop it;
 *         IC_CHAN_CLOSED  nothing was taken, the caller still owns *elem (and must drop it):
 *                         the channel is closed, or the channel was full and the calling task
 *                         is cancelled (already on entry, or while blocked).
 *       A cancelled task can still send without blocking when there is room.
 *
 *   int ic_chan_recv(ic_chan *c, void *out)
 *       Moves the oldest element into *out, blocking while the channel is empty.  Returns
 *         IC_CHAN_OK      *out holds an element that the caller now owns;
 *         IC_CHAN_CLOSED  *out is untouched: the channel is closed AND drained, or it was
 *                         empty and the calling task is cancelled (on entry or while blocked).
 *       Elements queued before close are still delivered after it.  A cancelled task can
 *       still receive elements that are already queued.  `for x in ch` is: loop on
 *       ic_chan_recv until it returns IC_CHAN_CLOSED.
 *
 *   int ic_chan_try_recv(ic_chan *c, void *out)
 *       Never blocks.  IC_CHAN_OK as above; IC_CHAN_EMPTY if the channel is open and empty;
 *       IC_CHAN_CLOSED if it is closed and drained.  (`try_recv` in Ichor is `None` for both
 *       EMPTY and CLOSED.)  Not affected by cancellation.
 *
 *   void ic_chan_close(ic_chan *c)
 *       Closes the channel and wakes every blocked sender (-> CLOSED) and receiver (-> the
 *       remaining elements, then CLOSED).  Idempotent.  Queued elements stay queued.
 *
 * Result codes are stable: IC_CHAN_OK == 0, IC_CHAN_CLOSED == 1, IC_CHAN_EMPTY == 2.
 *
 * ============================================================================================
 *  5. MUTEX CELL AND ATOMIC
 * ============================================================================================
 *
 * `ic_mutex` is a heap-allocated, address-stable cell: a lock plus `value_size` bytes of
 * payload (aligned for max_align_t), which is where the `T` of a `Mutex<T>` lives.  The Ichor
 * `Mutex<T>` value is just the `ic_mutex *` and can be moved freely.
 *
 *   ic_mutex *ic_mutex_new(size_t value_size)   // unlocked; payload zero-filled
 *   void     *ic_mutex_value(ic_mutex *m)       // payload address WITHOUT locking: only for
 *                                               // the initial store in `Mutex.new` and for
 *                                               // dropping the payload before ic_mutex_free
 *   void     *ic_mutex_lock(ic_mutex *m)        // blocks until acquired; returns the payload
 *   void      ic_mutex_unlock(ic_mutex *m)
 *   void      ic_mutex_free(ic_mutex *m)        // does not touch the payload; drop it first
 *
 *       `m.lock(f)` is:  T *p = ic_mutex_lock(m);  r = f(p);  ic_mutex_unlock(m);
 *       Locking a mutex that the calling thread already holds is a panic ("Mutex is already
 *       locked by this task") instead of a deadlock.  Unlocking a mutex the caller does not
 *       hold, and freeing a locked mutex, are panics too.  Locking is not a cancellation
 *       point: critical sections are expected to be short.
 *
 * `ic_atomic` is an int64 that tasks may share.  It is a plain struct holding one atomic
 * word; it can be embedded in other values and moved while nobody else is using it.
 *
 *   void    ic_atomic_init(ic_atomic *a, int64_t v)
 *   int64_t ic_atomic_load(ic_atomic *a)
 *   void    ic_atomic_store(ic_atomic *a, int64_t v)
 *   int64_t ic_atomic_add(ic_atomic *a, int64_t delta)
 *       Atomically adds and returns the NEW value.  Signed overflow is a panic
 *       ("Atomic.add overflow"), in which case the stored value is left unchanged.
 *
 * All atomic operations are sequentially consistent.
 */
#ifndef IC_TASK_H
#define IC_TASK_H

#include <pthread.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* ---- 1. tasks, groups, cancellation ------------------------------------------------------ */

typedef void (*ic_task_fn)(void *arg);

struct ic_task; /* private */

/* Public only so that a group can live on the stack.  Treat every field as private. */
typedef struct ic_group {
    pthread_mutex_t mu;       /* guards head, tail, cancelled */
    struct ic_task *head;     /* tasks not yet joined, oldest first */
    struct ic_task *tail;
    struct ic_task *owner;    /* the task that initialised the group; NULL for a non-task thread */
    struct ic_group *prev;    /* siblings in the owner's list of child groups */
    struct ic_group *next;
    int cancelled;
    int live;                 /* 1 between ic_group_init and ic_group_wait */
} ic_group;

void ic_group_init(ic_group *g);
void ic_group_spawn(ic_group *g, ic_task_fn fn, void *arg);
void ic_group_wait(ic_group *g);
void ic_group_cancel(ic_group *g);
bool ic_task_cancelled(void);

/* The same for the runtime itself: not a call of `cancelled()` by the program, so a recording does not count it. */
bool ic_task_was_cancelled(void);
/* Is the calling thread a task (started by ic_group_spawn / ic_gather / ic_first)? */
bool ic_task_is_task(void);
/* The number of task threads that have been started and not yet joined. */
size_t ic_task_live(void);

/* ---- 2. gather / first -------------------------------------------------------------------- */

typedef int (*ic_thunk_fn)(void *env);

typedef struct ic_thunk {
    ic_thunk_fn fn;
    void *env;
} ic_thunk;

#define IC_GATHER_OK ((ptrdiff_t)-1)

ptrdiff_t ic_gather(const ic_thunk *thunks, size_t n);
size_t ic_first(const ic_thunk *thunks, size_t n);

/* ---- 3. sleep ----------------------------------------------------------------------------- */

bool ic_sleep_ms(uint64_t ms);

/* ---- 4. channels -------------------------------------------------------------------------- */

enum { IC_CHAN_OK = 0, IC_CHAN_CLOSED = 1, IC_CHAN_EMPTY = 2 };

typedef struct ic_chan ic_chan;
typedef void (*ic_drop_fn)(void *elem);

ic_chan *ic_chan_new(size_t elem_size, size_t capacity, ic_drop_fn drop);
ic_chan *ic_chan_retain(ic_chan *c);
void ic_chan_release(ic_chan *c);
int ic_chan_send(ic_chan *c, const void *elem);
int ic_chan_recv(ic_chan *c, void *out);
int ic_chan_try_recv(ic_chan *c, void *out);
void ic_chan_close(ic_chan *c);

/* ---- 5. mutex cell, atomic ---------------------------------------------------------------- */

typedef struct ic_mutex ic_mutex;

ic_mutex *ic_mutex_new(size_t value_size);
void *ic_mutex_value(ic_mutex *m);
void *ic_mutex_lock(ic_mutex *m);
void ic_mutex_unlock(ic_mutex *m);
void ic_mutex_free(ic_mutex *m);

typedef struct ic_atomic {
    _Atomic int64_t v;
} ic_atomic;

void ic_atomic_init(ic_atomic *a, int64_t v);
int64_t ic_atomic_load(ic_atomic *a);
void ic_atomic_store(ic_atomic *a, int64_t v);
int64_t ic_atomic_add(ic_atomic *a, int64_t delta);

#endif /* IC_TASK_H */
