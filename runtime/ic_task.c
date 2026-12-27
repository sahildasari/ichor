/*
 * ic_task.c -- structured concurrency runtime for Ichor.  See ic_task.h for the API contract.
 *
 * Design notes (for maintainers)
 * ------------------------------
 * Parking.  Every thread has a *parker*: a mutex, a condition variable and a one-shot
 * `notified` token.  All cancellation-aware blocking (sleep, channel send/recv) is "park on
 * my own parker"; whoever wants to wake a thread sets its token.  A token that arrives before
 * the thread parks is not lost, and a stale token only causes one harmless extra trip round
 * the caller's re-check loop.  Tasks carry their parker in the task record; other threads
 * (the main thread) get a lazily initialised thread-local one.
 *
 * Cancellation.  ic_group_cancel walks the tree downwards: group -> its tasks -> their child
 * groups -> ...  For each task it sets the atomic `cancelled` flag and then sets the parker
 * token.  Waiters always test the flag BEFORE parking, and the flag is always set BEFORE the
 * token, so a cancel can never be missed.
 *
 * Lock order (a thread may only acquire downwards in this list):
 *     task.tree_mu  >  child group.mu  >  member task.tree_mu  > ...     (down the tree)
 *     chan.mu       >  parker.mu
 * parker.mu is a leaf.  Nothing acquires a tree lock while holding a channel lock or vice
 * versa, and tree locks are only ever nested parent-before-child, so there are no cycles.
 *
 * Lifetimes.  A task record stays in its group's list until ic_group_wait has joined its
 * thread, so cancellers (which hold group.mu) never see a freed task.  A group stays in its
 * owner's child list until ic_group_wait unlinks it under owner.tree_mu, which a canceller
 * coming from above holds for the whole descent.
 *
 * Channels.  A blocked sender/receiver puts a waiter node (on its own stack) on the channel's
 * FIFO wait queue and parks.  Wakers pop a node and set that thread's token, both under
 * chan.mu.  The woken thread re-takes chan.mu, unlinks its node if it is still queued, and
 * re-checks the channel from the top.  Every element queued wakes one parked receiver and
 * every element taken wakes one parked sender.  No wake-up can be swallowed, because a woken
 * thread always uses what it was woken for if it is still there -- "an element is queued"
 * and "there is room" are tested before "am I cancelled".  Stated as an invariant that holds
 * whenever chan.mu is free, with P = number of receivers popped from recvq that have not
 * re-taken the lock yet:   recvq non-empty  =>  count <= P   (and the mirror image for
 * senders and free room).  So elements never sit in the queue while a receiver sleeps with
 * nobody on the way to take them.
 */

#ifdef IC_TASK_CONFIG
#include IC_TASK_CONFIG
#endif

#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif

#include "ic_task.h"
#include "ic_order.h"
#include "ic_step.h"

#include <errno.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifndef IC_MALLOC
#define IC_MALLOC(n) malloc(n)
#endif
#ifndef IC_REALLOC
#define IC_REALLOC(p, n) realloc((p), (n))
#endif
#ifndef IC_FREE
#define IC_FREE(p) free(p)
#endif
#ifndef IC_PANIC
#define IC_PANIC(msg) (fprintf(stderr, "panic: %s\n", (msg)), fflush(stderr), exit(70))
#endif

/* Code run on the task's thread before and after the task, in one block. */
#ifndef IC_THREAD_ENTER
#define IC_THREAD_ENTER() ((void)0)
#define IC_THREAD_LEAVE() ((void)0)
#endif

/* Clock used for timed waits.  macOS has no pthread_condattr_setclock, so it falls back to
 * the realtime clock there (that branch is untested: development happens on Linux). */
#if defined(__APPLE__)
#define IC__CLOCK CLOCK_REALTIME
#else
#define IC__CLOCK CLOCK_MONOTONIC
#define IC__HAVE_CONDATTR_SETCLOCK 1
#endif

static _Noreturn void ic__panic(const char *msg) {
    IC_PANIC(msg);
    abort(); /* only reached if a custom IC_PANIC returns */
}

static void *ic__alloc(size_t n) {
    void *p = IC_MALLOC(n ? n : 1);
    if (!p) ic__panic("out of memory");
    return p;
}

/* ============================================================================================
 *  Parker
 * ========================================================================================== */

typedef struct ic__parker {
    pthread_mutex_t mu;
    pthread_cond_t cv;
    int notified; /* guarded by mu */
} ic__parker;

static void ic__parker_init(ic__parker *p) {
    pthread_condattr_t attr;
    if (pthread_mutex_init(&p->mu, NULL) != 0) ic__panic("cannot create a mutex");
    if (pthread_condattr_init(&attr) != 0) ic__panic("cannot create a condition variable");
#ifdef IC__HAVE_CONDATTR_SETCLOCK
    pthread_condattr_setclock(&attr, IC__CLOCK);
#endif
    if (pthread_cond_init(&p->cv, &attr) != 0) ic__panic("cannot create a condition variable");
    pthread_condattr_destroy(&attr);
    p->notified = 0;
}

static void ic__parker_destroy(ic__parker *p) {
    pthread_cond_destroy(&p->cv);
    pthread_mutex_destroy(&p->mu);
}

/* Block until the token is set; consume it. */
static void ic__park(ic__parker *p) {
    pthread_mutex_lock(&p->mu);
    while (!p->notified) pthread_cond_wait(&p->cv, &p->mu);
    p->notified = 0;
    pthread_mutex_unlock(&p->mu);
}

/* Block until the token is set or the absolute time `deadline_ns` (on IC__CLOCK) passes. */
static void ic__park_until(ic__parker *p, int64_t deadline_ns) {
    struct timespec ts;
    ts.tv_sec = (time_t)(deadline_ns / 1000000000);
    ts.tv_nsec = (long)(deadline_ns % 1000000000);
    pthread_mutex_lock(&p->mu);
    while (!p->notified) {
        if (pthread_cond_timedwait(&p->cv, &p->mu, &ts) == ETIMEDOUT) break;
    }
    p->notified = 0;
    pthread_mutex_unlock(&p->mu);
}

static void ic__unpark(ic__parker *p) {
    pthread_mutex_lock(&p->mu);
    p->notified = 1;
    pthread_cond_signal(&p->cv);
    pthread_mutex_unlock(&p->mu);
}

/* ============================================================================================
 *  Tasks and groups
 * ========================================================================================== */

typedef struct ic_task {
    ic__parker park;
    pthread_mutex_t tree_mu; /* guards `children`; `cancelled` is only written under it */
    atomic_bool cancelled;
    ic_group *children;      /* groups this task initialised and has not waited yet */
    struct ic_task *next;    /* next task in the owning group's list (guarded by group.mu) */
    pthread_t thread;
    ic_order_task *order;    /* NULL unless the run is recorded or replayed */
    ic_task_fn fn;
    void *arg;
} ic_task;

static _Thread_local ic_task *ic__cur_task;      /* NULL on threads we did not start */
static _Thread_local ic__parker *ic__cur_parker; /* NULL until first needed on such threads */
static _Thread_local ic__parker ic__foreign_parker;

static pthread_once_t ic__foreign_once = PTHREAD_ONCE_INIT;
static pthread_key_t ic__foreign_key;
static int ic__foreign_key_ok;

static void ic__foreign_parker_exit(void *p) { ic__parker_destroy((ic__parker *)p); }

static void ic__foreign_key_make(void) {
    ic__foreign_key_ok = pthread_key_create(&ic__foreign_key, ic__foreign_parker_exit) == 0;
}

static ic__parker *ic__self_parker(void) {
    ic__parker *p = ic__cur_parker;
    if (!p) {
        /* A thread that was not started by ic_group_spawn (normally: the main thread). */
        p = &ic__foreign_parker;
        ic__parker_init(p);
        pthread_once(&ic__foreign_once, ic__foreign_key_make);
        if (ic__foreign_key_ok) pthread_setspecific(ic__foreign_key, p); /* destroy at thread exit */
        ic__cur_parker = p;
    }
    return p;
}

bool ic_task_is_task(void) { return ic__cur_task != NULL; }

static atomic_size_t ic__live_count;
size_t ic_task_live(void) { return atomic_load(&ic__live_count); }

static bool ic__cancelled(void) {
    ic_task *t = ic__cur_task;
    return t != NULL && atomic_load(&t->cancelled);
}

bool ic_task_was_cancelled(void) { return ic__cancelled(); }

bool ic_task_cancelled(void) {
    return ic_order_cancelled(ic__cancelled());
}

static void *ic__task_main(void *p) {
    ic_task *t = (ic_task *)p;
    ic__cur_task = t;
    ic__cur_parker = &t->park;
    ic_order_enter(t->order);
    IC_THREAD_ENTER();
    t->fn(t->arg);
    ic_order_leave();
    IC_THREAD_LEAVE();
    return NULL;
}

static void ic__task_cancel(ic_task *t) {
    bool fresh = false;
    pthread_mutex_lock(&t->tree_mu);
    if (!atomic_load(&t->cancelled)) {
        fresh = true;
        atomic_store(&t->cancelled, true);
        for (ic_group *g = t->children; g; g = g->next) ic_group_cancel(g);
    }
    pthread_mutex_unlock(&t->tree_mu);
    /* After the flag: a waiter that saw the flag clear will find the token. */
    if (fresh) ic__unpark(&t->park);
}

void ic_group_init(ic_group *g) {
    ic_task *owner = ic__cur_task;
    if (pthread_mutex_init(&g->mu, NULL) != 0) ic__panic("cannot create a mutex");
    g->head = NULL;
    g->tail = NULL;
    g->owner = owner;
    g->prev = NULL;
    g->next = NULL;
    g->cancelled = 0;
    g->live = 1;
    if (owner) {
        /* Under tree_mu, so that a concurrent cancel of the owner either sees this group in
         * the child list or has already set the flag we read here. */
        pthread_mutex_lock(&owner->tree_mu);
        g->cancelled = atomic_load(&owner->cancelled) ? 1 : 0;
        g->next = owner->children;
        if (g->next) g->next->prev = g;
        owner->children = g;
        pthread_mutex_unlock(&owner->tree_mu);
    }
}

void ic_group_spawn(ic_group *g, ic_task_fn fn, void *arg) {
    pthread_attr_t attr;
    int rc;
    ic_task *t;
    if (!g->live) ic__panic("spawn into a group that is not active");
    t = (ic_task *)ic__alloc(sizeof *t);

    ic__parker_init(&t->park);
    if (pthread_mutex_init(&t->tree_mu, NULL) != 0) ic__panic("cannot create a mutex");
    t->children = NULL;
    t->next = NULL;
    t->fn = fn;
    t->arg = arg;
    t->order = ic_order_spawn();

    if (pthread_attr_init(&attr) != 0) ic__panic("cannot start a task");
#ifdef IC_TASK_STACK_SIZE
    pthread_attr_setstacksize(&attr, (size_t)(IC_TASK_STACK_SIZE));
#endif
    if (ic_step_task_stack() != 0) pthread_attr_setstacksize(&attr, ic_step_task_stack());

    /* The thread is created and linked under g->mu so that ic_group_cancel sees either the
     * flag we copied or the task in the list, and so that `t->thread` is published together
     * with the list link. */
    pthread_mutex_lock(&g->mu);
    atomic_init(&t->cancelled, g->cancelled != 0);
    rc = pthread_create(&t->thread, &attr, ic__task_main, t);
    if (rc == 0) {
        if (g->tail) g->tail->next = t;
        else g->head = t;
        g->tail = t;
        atomic_fetch_add(&ic__live_count, 1);
    }
    pthread_mutex_unlock(&g->mu);
    pthread_attr_destroy(&attr);
    if (rc != 0) ic__panic("cannot start a task (thread creation failed)");
}

void ic_group_cancel(ic_group *g) {
    if (!g->live) return; /* already waited: nothing left to cancel */
    if (ic_order_replaying()) return; /* what the tasks noticed of it is in the recording */
    pthread_mutex_lock(&g->mu);
    if (!g->cancelled) {
        g->cancelled = 1;
        for (ic_task *t = g->head; t; t = t->next) ic__task_cancel(t);
    }
    pthread_mutex_unlock(&g->mu);
}

void ic_group_wait(ic_group *g) {
    ic_task *owner;
    if (!g->live) return;
    owner = g->owner;
    if (owner != ic__cur_task) ic__panic("group waited by a task that does not own it");

    for (;;) {
        ic_task *t;
        pthread_mutex_lock(&g->mu);
        t = g->head;
        pthread_mutex_unlock(&g->mu);
        if (!t) break;
        /* `t` stays in the list while we join it, so a cancel can still reach it, and any
         * task it spawns into this group is appended behind it. */
        ic_order_join(t->order);
        pthread_join(t->thread, NULL);
        atomic_fetch_sub(&ic__live_count, 1);
        ic_order_joined(t->order);
        pthread_mutex_lock(&g->mu);
        g->head = t->next;
        if (!g->head) g->tail = NULL;
        pthread_mutex_unlock(&g->mu);
        pthread_mutex_destroy(&t->tree_mu);
        ic__parker_destroy(&t->park);
        IC_FREE(t);
    }

    if (owner) {
        pthread_mutex_lock(&owner->tree_mu);
        if (g->prev) g->prev->next = g->next;
        else owner->children = g->next;
        if (g->next) g->next->prev = g->prev;
        pthread_mutex_unlock(&owner->tree_mu);
    }
    pthread_mutex_destroy(&g->mu);
    g->live = 0;
}

/* ============================================================================================
 *  gather / first
 * ========================================================================================== */

typedef struct ic__multi {
    ic_group group;
    atomic_ptrdiff_t decided; /* -1, or the index of the first failure / the winner */
} ic__multi;

typedef struct ic__slot {
    ic_thunk thunk;
    ic__multi *multi;
    ptrdiff_t index;
} ic__slot;

static void ic__decide(ic__slot *s) {
    ptrdiff_t expected = -1;
    bool first;
    ic_order_begin('e'); /* also when it is not the first: a replay cannot know that before its turn */
    first = atomic_compare_exchange_strong(&s->multi->decided, &expected, s->index);
    ic_order_end();
    if (first)
        ic_group_cancel(&s->multi->group);
}

static void ic__gather_task(void *p) {
    ic__slot *s = (ic__slot *)p;
    if (s->thunk.fn(s->thunk.env) != 0) ic__decide(s);
}

static void ic__first_task(void *p) {
    ic__slot *s = (ic__slot *)p;
    (void)s->thunk.fn(s->thunk.env);
    ic__decide(s);
}

static ptrdiff_t ic__run_all(const ic_thunk *thunks, size_t n, ic_task_fn body) {
    ic__multi m;
    ic__slot *slots;
    ptrdiff_t decided;
    if (n > (size_t)PTRDIFF_MAX / sizeof *slots) ic__panic("too many tasks");
    slots = (ic__slot *)ic__alloc(n * sizeof *slots);
    atomic_init(&m.decided, -1);
    ic_group_init(&m.group);
    for (size_t i = 0; i < n; i++) {
        slots[i].thunk = thunks[i];
        slots[i].multi = &m;
        slots[i].index = (ptrdiff_t)i;
        ic_group_spawn(&m.group, body, &slots[i]);
    }
    ic_group_wait(&m.group);
    decided = atomic_load(&m.decided);
    IC_FREE(slots);
    return decided;
}

ptrdiff_t ic_gather(const ic_thunk *thunks, size_t n) {
    if (n == 0) return IC_GATHER_OK;
    return ic__run_all(thunks, n, ic__gather_task);
}

size_t ic_first(const ic_thunk *thunks, size_t n) {
    if (n == 0) ic__panic("first with no expressions");
    return (size_t)ic__run_all(thunks, n, ic__first_task);
}

/* ============================================================================================
 *  Sleep
 * ========================================================================================== */

static int64_t ic__now_ns(void) {
    struct timespec ts;
    clock_gettime(IC__CLOCK, &ts);
    return (int64_t)ts.tv_sec * 1000000000 + (int64_t)ts.tv_nsec;
}

bool ic_sleep_ms(uint64_t ms) {
    ic__parker *p = ic__self_parker();
    int64_t now = ic__now_ns();
    int64_t deadline;
    /* Saturate: a deadline past INT64_MAX ns (~292 years) means "until cancelled". */
    if (ms > (uint64_t)(INT64_MAX - now) / 1000000u) deadline = INT64_MAX;
    else deadline = now + (int64_t)ms * 1000000;

    for (;;) {
        if (ic__cancelled()) return true;
        if (ic__now_ns() >= deadline) return false;
        ic__park_until(p, deadline);
    }
}

/* ============================================================================================
 *  Channels
 * ========================================================================================== */

typedef struct ic__waiter {
    struct ic__waiter *prev, *next;
    ic__parker *park;
    int queued; /* guarded by chan.mu */
} ic__waiter;

typedef struct ic__waitq {
    ic__waiter *head, *tail;
} ic__waitq;

struct ic_chan {
    pthread_mutex_t mu;
    atomic_size_t refs;
    size_t elem_size;
    size_t capacity; /* 0 = unbounded */
    ic_drop_fn drop;
    /* Ring buffer: `count` elements starting at slot `head`, `slots` slots allocated.
     * Unused when elem_size == 0. */
    unsigned char *buf;
    size_t slots;
    size_t head;
    size_t count;
    int closed;
    ic__waitq recvq; /* parked receivers */
    ic__waitq sendq; /* parked senders (bounded channels only) */
};

static void ic__waitq_push(ic__waitq *q, ic__waiter *w) {
    w->next = NULL;
    w->prev = q->tail;
    if (q->tail) q->tail->next = w;
    else q->head = w;
    q->tail = w;
    w->queued = 1;
}

static void ic__waitq_remove(ic__waitq *q, ic__waiter *w) {
    if (w->prev) w->prev->next = w->next;
    else q->head = w->next;
    if (w->next) w->next->prev = w->prev;
    else q->tail = w->prev;
    w->queued = 0;
}

/* Pop the longest-waiting thread and wake it.  Called with chan.mu held, which is what keeps
 * the waiter node (on the waiter's stack) and its parker alive: the waiter cannot return
 * without re-taking chan.mu. */
static void ic__waitq_wake_one(ic__waitq *q) {
    ic__waiter *w = q->head;
    if (w) {
        ic__waitq_remove(q, w);
        ic__unpark(w->park);
    }
}

static bool ic__chan_has_room(const ic_chan *c) {
    return c->capacity == 0 || c->count < c->capacity;
}

static void ic__chan_grow(ic_chan *c) {
    size_t old = c->slots;
    size_t want;
    unsigned char *nb;
    if (old > SIZE_MAX / 2) ic__panic("channel too large");
    want = old ? old * 2 : 8;
    if (c->capacity != 0 && want > c->capacity) want = c->capacity;
    if (want > SIZE_MAX / c->elem_size) ic__panic("channel too large");
    nb = (unsigned char *)IC_REALLOC(c->buf, want * c->elem_size);
    if (!nb) ic__panic("out of memory");
    /* Only called when the ring is full.  If it wraps, the elements are [head, old) followed
     * by [0, head): slide the first run to the end of the new buffer to reopen the gap. */
    if (c->head != 0) {
        size_t run = old - c->head;
        size_t new_head = want - run;
        memmove(nb + new_head * c->elem_size, nb + c->head * c->elem_size, run * c->elem_size);
        c->head = new_head;
    }
    c->buf = nb;
    c->slots = want;
}

/* Precondition: the channel has room.  Wakes one parked receiver. */
static void ic__chan_push(ic_chan *c, const void *elem) {
    if (c->count == SIZE_MAX) ic__panic("channel too large");
    if (c->elem_size != 0) {
        size_t at;
        if (c->count == c->slots) ic__chan_grow(c);
        at = c->head + c->count;
        if (at >= c->slots) at -= c->slots;
        memcpy(c->buf + at * c->elem_size, elem, c->elem_size);
    }
    c->count++;
    ic__waitq_wake_one(&c->recvq);
}

/* Precondition: count > 0.  Wakes one parked sender. */
static void ic__chan_pop(ic_chan *c, void *out) {
    if (c->elem_size != 0) {
        memcpy(out, c->buf + c->head * c->elem_size, c->elem_size);
        c->head++;
        if (c->head == c->slots) c->head = 0;
    }
    c->count--;
    ic__waitq_wake_one(&c->sendq);
}

/* Park the calling thread on `q`.  Called with chan.mu held; returns with it held. */
static void ic__chan_block(ic_chan *c, ic__waitq *q) {
    ic__waiter w;
    w.park = ic__self_parker();
    ic__waitq_push(q, &w);
    pthread_mutex_unlock(&c->mu);
    ic__park(w.park);
    pthread_mutex_lock(&c->mu);
    if (w.queued) ic__waitq_remove(q, &w); /* woken by cancellation or a stale token */
}

ic_chan *ic_chan_new(size_t elem_size, size_t capacity, ic_drop_fn drop) {
    ic_chan *c = (ic_chan *)ic__alloc(sizeof *c);
    if (pthread_mutex_init(&c->mu, NULL) != 0) ic__panic("cannot create a mutex");
    atomic_init(&c->refs, 1);
    c->elem_size = elem_size;
    c->capacity = capacity;
    c->drop = drop;
    c->buf = NULL;
    c->slots = 0;
    c->head = 0;
    c->count = 0;
    c->closed = 0;
    c->recvq.head = c->recvq.tail = NULL;
    c->sendq.head = c->sendq.tail = NULL;
    return c;
}

ic_chan *ic_chan_retain(ic_chan *c) {
    atomic_fetch_add(&c->refs, 1);
    return c;
}

void ic_chan_release(ic_chan *c) {
    if (atomic_fetch_sub(&c->refs, 1) != 1) return;
    /* Last handle: nobody else can reach the channel any more, so no locking. */
    if (c->drop) {
        while (c->count > 0) {
            /* For zero-size elements there is no storage; pass some valid address. */
            void *elem = c->elem_size ? (void *)(c->buf + c->head * c->elem_size) : (void *)c;
            c->drop(elem);
            if (c->elem_size != 0 && ++c->head == c->slots) c->head = 0;
            c->count--;
        }
    }
    IC_FREE(c->buf);
    pthread_mutex_destroy(&c->mu);
    IC_FREE(c);
}

/* Replay (ic_order.h). Whether an operation can go on is decided by its turn, so nothing blocks:
 * at its turn a `recv` finds its element, because the `send` came earlier. `z` is an operation that
 * cancellation ended. */
static int ic__chan_replay_send(ic_chan *c, const void *elem) {
    int rc = IC_CHAN_CLOSED;
    if (ic_order_take("sz") == 's') {
        pthread_mutex_lock(&c->mu);
        if (!c->closed) {
            if (!ic__chan_has_room(c)) ic_order_impossible("Channel.send, and the channel is full");
            ic__chan_push(c, elem);
            rc = IC_CHAN_OK;
        }
        pthread_mutex_unlock(&c->mu);
    }
    ic_order_pass();
    return rc;
}

static int ic__chan_replay_recv(ic_chan *c, void *out) {
    int rc = IC_CHAN_CLOSED;
    if (ic_order_take("rz") == 'r') {
        pthread_mutex_lock(&c->mu);
        if (c->count > 0) {
            ic__chan_pop(c, out);
            rc = IC_CHAN_OK;
        } else if (!c->closed) {
            ic_order_impossible("Channel.recv, and the channel is empty");
        }
        pthread_mutex_unlock(&c->mu);
    }
    ic_order_pass();
    return rc;
}

int ic_chan_send(ic_chan *c, const void *elem) {
    int rc;
    char tag = 's';
    ic_order_ready();
    if (ic_order_replaying()) return ic__chan_replay_send(c, elem);
    pthread_mutex_lock(&c->mu);
    for (;;) {
        if (c->closed) {
            rc = IC_CHAN_CLOSED;
            break;
        }
        if (ic__chan_has_room(c)) {
            ic__chan_push(c, elem);
            rc = IC_CHAN_OK;
            break;
        }
        if (ic__cancelled()) {
            rc = IC_CHAN_CLOSED;
            tag = 'z';
            break;
        }
        ic__chan_block(c, &c->sendq);
    }
    ic_order_note(tag);
    pthread_mutex_unlock(&c->mu);
    return rc;
}

int ic_chan_recv(ic_chan *c, void *out) {
    int rc;
    char tag = 'r';
    ic_order_ready();
    if (ic_order_replaying()) return ic__chan_replay_recv(c, out);
    pthread_mutex_lock(&c->mu);
    for (;;) {
        if (c->count > 0) {
            ic__chan_pop(c, out);
            rc = IC_CHAN_OK;
            break;
        }
        if (c->closed) {
            rc = IC_CHAN_CLOSED;
            break;
        }
        if (ic__cancelled()) {
            rc = IC_CHAN_CLOSED;
            tag = 'z';
            break;
        }
        ic__chan_block(c, &c->recvq);
    }
    ic_order_note(tag); /* while c->mu is held: the recording has the order of this channel */
    pthread_mutex_unlock(&c->mu);
    return rc;
}

int ic_chan_try_recv(ic_chan *c, void *out) {
    int rc;
    bool replay = ic_order_replaying();
    ic_order_ready();
    if (replay) ic_order_take("y");
    pthread_mutex_lock(&c->mu);
    if (c->count > 0) {
        ic__chan_pop(c, out);
        rc = IC_CHAN_OK;
    } else {
        rc = c->closed ? IC_CHAN_CLOSED : IC_CHAN_EMPTY;
    }
    if (!replay) ic_order_note('y');
    pthread_mutex_unlock(&c->mu);
    if (replay) ic_order_pass();
    return rc;
}

void ic_chan_close(ic_chan *c) {
    bool replay = ic_order_replaying();
    ic_order_ready();
    if (replay) ic_order_take("c");
    pthread_mutex_lock(&c->mu);
    c->closed = 1;
    while (c->recvq.head) ic__waitq_wake_one(&c->recvq);
    while (c->sendq.head) ic__waitq_wake_one(&c->sendq);
    if (!replay) ic_order_note('c');
    pthread_mutex_unlock(&c->mu);
    if (replay) ic_order_pass();
}

/* ============================================================================================
 *  Mutex cell
 * ========================================================================================== */

struct ic_mutex {
    pthread_mutex_t mu;
    atomic_uintptr_t owner; /* identity of the holding thread, 0 when unlocked */
};

/* The payload follows the header, at an offset that suits any type. */
typedef union ic__mutex_hdr {
    struct ic_mutex m;
    max_align_t align;
} ic__mutex_hdr;

/* The address of a thread-local is a per-thread identity that also works on the main thread. */
static _Thread_local char ic__self_anchor;

static uintptr_t ic__self_id(void) { return (uintptr_t)&ic__self_anchor; }

ic_mutex *ic_mutex_new(size_t value_size) {
    ic__mutex_hdr *h;
    if (value_size > SIZE_MAX - sizeof *h) ic__panic("Mutex payload too large");
    h = (ic__mutex_hdr *)ic__alloc(sizeof *h + value_size);
    if (pthread_mutex_init(&h->m.mu, NULL) != 0) ic__panic("cannot create a mutex");
    atomic_init(&h->m.owner, 0);
    if (value_size) memset((unsigned char *)h + sizeof *h, 0, value_size);
    return &h->m;
}

void *ic_mutex_value(ic_mutex *m) { return (unsigned char *)m + sizeof(ic__mutex_hdr); }

void *ic_mutex_lock(ic_mutex *m) {
    uintptr_t self = ic__self_id();
    bool replay = ic_order_replaying();
    ic_order_ready();
    /* `owner` can only equal our id if we stored it ourselves, so this test has no
     * false positives whatever other threads are doing. */
    if (atomic_load(&m->owner) == self) ic__panic("Mutex is already locked by this task");
    /* Replay: whoever still holds it gives it back without another event, or that would come first. */
    if (replay) {
        ic_order_take("m");
        ic_order_lock(&m->mu, 'm');
    } else {
        pthread_mutex_lock(&m->mu);
    }
    atomic_store(&m->owner, self);
    if (replay) ic_order_pass();
    else ic_order_note('m'); /* while it is held: the next owner's event comes later */
    return ic_mutex_value(m);
}

void ic_mutex_unlock(ic_mutex *m) {
    if (atomic_load(&m->owner) != ic__self_id())
        ic__panic("Mutex unlocked by a task that does not hold it");
    atomic_store(&m->owner, 0);
    pthread_mutex_unlock(&m->mu);
}

void ic_mutex_free(ic_mutex *m) {
    if (atomic_load(&m->owner) != 0) ic__panic("Mutex freed while locked");
    pthread_mutex_destroy(&m->mu);
    IC_FREE(m);
}

/* ============================================================================================
 *  Atomic
 * ========================================================================================== */

void ic_atomic_init(ic_atomic *a, int64_t v) { atomic_init(&a->v, v); }

int64_t ic_atomic_load(ic_atomic *a) {
    ic_order_begin('a');
    int64_t v = atomic_load(&a->v);
    ic_order_end();
    return v;
}

void ic_atomic_store(ic_atomic *a, int64_t v) {
    ic_order_begin('a');
    atomic_store(&a->v, v);
    ic_order_end();
}

int64_t ic_atomic_add(ic_atomic *a, int64_t delta) {
    ic_order_begin('a');
    int64_t old = atomic_load(&a->v);
    int64_t sum = 0;
    bool overflow;
    do {
        overflow = (delta > 0 && old > INT64_MAX - delta) || (delta < 0 && old < INT64_MIN - delta);
        if (overflow) break;
        sum = old + delta;
    } while (!atomic_compare_exchange_weak(&a->v, &old, sum));
    ic_order_end(); /* the panic is an event of its own */
    if (overflow) ic__panic("Atomic.add overflow");
    return sum;
}
