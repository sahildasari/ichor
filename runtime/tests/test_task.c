/*
 * Tests for runtime/ic_task.{h,c}.  Build and run commands are in runtime/tests/README.md.
 *
 * Timing assertions: a task that would block for LONG_MS unless woken must be back within
 * PROMPT_MS of the cancel/close that wakes it.  The gap between the two is deliberately huge
 * so that sanitizers and a loaded machine cannot produce a false failure.
 *
 * The stress test runs for 3 seconds; set IC_STRESS_MS to change that.
 */
#define _POSIX_C_SOURCE 200809L

#include "../ic_task.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define LONG_MS 60000u
#define PROMPT_MS 3000

#define CHECK(c)                                                                         \
    do {                                                                                 \
        if (!(c)) {                                                                      \
            fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__, #c);        \
            exit(1);                                                                     \
        }                                                                                \
    } while (0)

static const char *g_self; /* argv[0], for the tests that re-run this program */

static int64_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* Heap-allocated elements, so the address sanitizer sees every leak and double free. */
static ic_atomic g_drops;

static int64_t *box(int64_t v) {
    int64_t *p = malloc(sizeof *p);
    CHECK(p != NULL);
    *p = v;
    return p;
}

static void drop_box(void *elem) {
    int64_t *p;
    memcpy(&p, elem, sizeof p);
    free(p);
    ic_atomic_add(&g_drops, 1);
}

/* ---------------------------------------------------------------------------------------- */
/* groups                                                                                   */
/* ---------------------------------------------------------------------------------------- */

typedef struct {
    ic_atomic *counter;
    ic_mutex *cell;
} many_env;

static void many_task(void *p) {
    many_env *e = p;
    CHECK(!ic_task_cancelled());
    ic_atomic_add(e->counter, 1);
    for (int i = 0; i < 100; i++) {
        int64_t *v = ic_mutex_lock(e->cell);
        *v += 1; /* a plain int64: only the mutex keeps this race-free */
        ic_mutex_unlock(e->cell);
    }
}

static void test_group_many_tasks(void) {
    enum { N = 200 };
    ic_group g;
    ic_atomic counter;
    many_env env;
    ic_atomic_init(&counter, 0);
    env.counter = &counter;
    env.cell = ic_mutex_new(sizeof(int64_t));
    CHECK((uintptr_t)ic_mutex_value(env.cell) % _Alignof(max_align_t) == 0);
    CHECK(*(int64_t *)ic_mutex_value(env.cell) == 0); /* payload starts zeroed */

    ic_group_init(&g);
    for (int i = 0; i < N; i++) ic_group_spawn(&g, many_task, &env);
    ic_group_wait(&g);
    ic_group_wait(&g); /* a second wait is a no-op */

    CHECK(ic_atomic_load(&counter) == N);
    CHECK(*(int64_t *)ic_mutex_lock(env.cell) == N * 100);
    ic_mutex_unlock(env.cell);
    ic_mutex_free(env.cell);
    CHECK(!ic_task_cancelled());

    ic_group_init(&g); /* an empty group; also: the storage can be reused */
    ic_group_wait(&g);
}

typedef struct {
    ic_group *g;
    ic_atomic *ran;
    int depth;
} chain_env;

static void chain_task(void *p) {
    chain_env *e = p;
    ic_atomic_add(e->ran, 1);
    if (e->depth > 0) {
        chain_env *next = malloc(sizeof *next);
        CHECK(next != NULL);
        *next = *e;
        next->depth--;
        ic_sleep_ms(1); /* so the owner is very likely inside ic_group_wait already */
        ic_group_spawn(e->g, chain_task, next);
    }
    free(e);
}

static void test_group_spawn_while_waiting(void) {
    ic_group g;
    ic_atomic ran;
    ic_atomic_init(&ran, 0);
    ic_group_init(&g);
    for (int i = 0; i < 4; i++) {
        chain_env *e = malloc(sizeof *e);
        CHECK(e != NULL);
        e->g = &g;
        e->ran = &ran;
        e->depth = 20;
        ic_group_spawn(&g, chain_task, e);
    }
    ic_group_wait(&g);
    CHECK(ic_atomic_load(&ran) == 4 * 21);
}

typedef struct {
    ic_atomic *leaves;
    int depth;
    int fanout;
} tree_env;

static void tree_task(void *p) {
    tree_env *e = p;
    if (e->depth == 0) {
        ic_atomic_add(e->leaves, 1);
    } else {
        ic_group g;
        tree_env child = *e;
        child.depth--;
        ic_group_init(&g);
        for (int i = 0; i < e->fanout; i++) ic_group_spawn(&g, tree_task, &child);
        ic_group_wait(&g); /* `child` outlives the children because of this wait */
    }
}

static void test_group_nested(void) {
    ic_group g;
    ic_atomic leaves;
    tree_env env;
    ic_atomic_init(&leaves, 0);
    env.leaves = &leaves;
    env.depth = 3;
    env.fanout = 3;
    ic_group_init(&g);
    for (int i = 0; i < 3; i++) ic_group_spawn(&g, tree_task, &env);
    ic_group_wait(&g);
    CHECK(ic_atomic_load(&leaves) == 3 * 27);
}

/* ---------------------------------------------------------------------------------------- */
/* cancellation                                                                             */
/* ---------------------------------------------------------------------------------------- */

static ic_atomic g_seen; /* bit set of observations made by the cancellation tests */

static void see(int bit) {
    /* bits are distinct per task, so a plain add is a set-bit */
    ic_atomic_add(&g_seen, (int64_t)1 << bit);
}

static void sleeper_task(void *p) {
    int bit = *(int *)p;
    bool early = ic_sleep_ms(LONG_MS);
    if (early && ic_task_cancelled()) see(bit);
}

static void born_cancelled_task(void *p) {
    int bit = *(int *)p;
    /* cancelled before it ever ran: no sleeping at all */
    if (ic_task_cancelled() && ic_sleep_ms(LONG_MS)) see(bit);
}

static void nesting_parent_task(void *p) {
    int *bits = p; /* bits[0]: this task, bits[1]: its child */
    ic_group inner;
    ic_group_init(&inner);
    ic_group_spawn(&inner, sleeper_task, &bits[1]);
    ic_group_wait(&inner); /* only returns once the child was cancelled through us */
    if (ic_task_cancelled()) see(bits[0]);
}

static void late_group_task(void *p) {
    int *bits = p; /* bits[0]: this task, bits[1]: a child spawned after cancellation */
    ic_group inner;
    if (ic_sleep_ms(LONG_MS)) see(bits[0]);
    ic_group_init(&inner); /* created by an already cancelled task */
    ic_group_spawn(&inner, born_cancelled_task, &bits[1]);
    ic_group_wait(&inner);
}

static void test_cancel_wakes_sleepers_and_propagates(void) {
    ic_group g;
    int s1 = 0, s2 = 1, nest[2] = {2, 3}, late[2] = {4, 5}, after = 6;
    int64_t t0, elapsed;
    ic_atomic_init(&g_seen, 0);

    ic_group_init(&g);
    ic_group_spawn(&g, sleeper_task, &s1);
    ic_group_spawn(&g, sleeper_task, &s2);
    ic_group_spawn(&g, nesting_parent_task, nest);
    ic_group_spawn(&g, late_group_task, late);
    ic_sleep_ms(50); /* let them all block */

    t0 = now_ms();
    ic_group_cancel(&g);
    ic_group_cancel(&g);                              /* idempotent */
    ic_group_spawn(&g, born_cancelled_task, &after);  /* spawned into a cancelled group */
    ic_group_wait(&g);
    elapsed = now_ms() - t0;

    CHECK(elapsed < PROMPT_MS);
    CHECK(ic_atomic_load(&g_seen) == 0x7f);
    ic_group_cancel(&g); /* after the wait: nothing to do, and no harm */
    CHECK(!ic_task_cancelled()); /* the main thread is never cancelled */
}

static void timed_sleep_task(void *p) {
    int64_t t0 = now_ms();
    bool early = ic_sleep_ms(30);
    int64_t elapsed = now_ms() - t0;
    CHECK(!early);
    CHECK(elapsed >= 30);
    CHECK(!ic_sleep_ms(0));
    *(int *)p = 1;
}

static void test_sleep_uncancelled(void) {
    ic_group g;
    int ran = 0;
    int64_t t0 = now_ms();
    CHECK(!ic_sleep_ms(30)); /* on the main thread */
    CHECK(now_ms() - t0 >= 30);
    CHECK(!ic_sleep_ms(0));

    ic_group_init(&g);
    ic_group_spawn(&g, timed_sleep_task, &ran);
    ic_group_wait(&g);
    CHECK(ran == 1);
}

typedef struct {
    ic_chan *ch;
    int rc;
    int64_t value;
} chan_op;

static void blocked_recv_task(void *p) {
    chan_op *op = p;
    int64_t *got = NULL;
    op->rc = ic_chan_recv(op->ch, &got);
    CHECK(got == NULL); /* untouched on CLOSED */
}

static void blocked_send_task(void *p) {
    chan_op *op = p;
    int64_t *v = box(op->value);
    op->rc = ic_chan_send(op->ch, &v);
    if (op->rc != IC_CHAN_OK) free(v); /* not taken: still ours */
}

static void test_cancel_wakes_channel_ops(void) {
    ic_group g;
    ic_chan *empty = ic_chan_new(sizeof(int64_t *), 0, drop_box);
    ic_chan *full = ic_chan_new(sizeof(int64_t *), 1, drop_box);
    chan_op r1 = {empty, -1, 0}, r2 = {empty, -1, 0}, s1 = {full, -1, 11}, s2 = {full, -1, 12};
    int64_t *v = box(7), *got = NULL;
    int64_t t0, elapsed;
    CHECK(ic_chan_send(full, &v) == IC_CHAN_OK);

    ic_group_init(&g);
    ic_group_spawn(&g, blocked_recv_task, &r1);
    ic_group_spawn(&g, blocked_recv_task, &r2);
    ic_group_spawn(&g, blocked_send_task, &s1);
    ic_group_spawn(&g, blocked_send_task, &s2);
    ic_sleep_ms(50);

    t0 = now_ms();
    ic_group_cancel(&g);
    ic_group_wait(&g);
    elapsed = now_ms() - t0;

    CHECK(elapsed < PROMPT_MS);
    CHECK(r1.rc == IC_CHAN_CLOSED && r2.rc == IC_CHAN_CLOSED);
    CHECK(s1.rc == IC_CHAN_CLOSED && s2.rc == IC_CHAN_CLOSED);

    /* Cancelling tasks does not close the channels they were using. */
    CHECK(ic_chan_try_recv(empty, &got) == IC_CHAN_EMPTY);
    CHECK(ic_chan_try_recv(full, &got) == IC_CHAN_OK && *got == 7);
    free(got);
    CHECK(ic_chan_try_recv(full, &got) == IC_CHAN_EMPTY);
    ic_chan_release(empty);
    ic_chan_release(full);
}

static void already_cancelled_task(void *p) {
    ic_chan **chans = p; /* [0]: unbounded holding one element, [1]: bounded(1), empty */
    int64_t *got = NULL, *v;
    int64_t t0;
    CHECK(ic_sleep_ms(LONG_MS)); /* returns when cancelled */
    CHECK(ic_task_cancelled());
    CHECK(ic_sleep_ms(0));       /* already cancelled: reports it even for a zero sleep */

    t0 = now_ms();
    /* An operation that does not need to block still works ... */
    CHECK(ic_chan_recv(chans[0], &got) == IC_CHAN_OK && *got == 41);
    free(got);
    v = box(42);
    CHECK(ic_chan_send(chans[1], &v) == IC_CHAN_OK);
    /* ... and one that would block reports CLOSED at once. */
    CHECK(ic_chan_recv(chans[0], &got) == IC_CHAN_CLOSED);
    v = box(43);
    CHECK(ic_chan_send(chans[1], &v) == IC_CHAN_CLOSED);
    free(v);
    CHECK(ic_chan_try_recv(chans[0], &got) == IC_CHAN_EMPTY); /* try_recv ignores cancellation */
    CHECK(now_ms() - t0 < PROMPT_MS);
}

static void test_already_cancelled_channel_ops(void) {
    ic_group g;
    ic_chan *chans[2];
    int64_t *v = box(41);
    int64_t drops0 = ic_atomic_load(&g_drops);
    chans[0] = ic_chan_new(sizeof(int64_t *), 0, drop_box);
    chans[1] = ic_chan_new(sizeof(int64_t *), 1, drop_box);
    CHECK(ic_chan_send(chans[0], &v) == IC_CHAN_OK);
    ic_group_init(&g);
    ic_group_spawn(&g, already_cancelled_task, chans);
    ic_sleep_ms(20);
    ic_group_cancel(&g);
    ic_group_wait(&g);
    ic_chan_release(chans[0]);
    ic_chan_release(chans[1]); /* still holds the 42 */
    CHECK(ic_atomic_load(&g_drops) == drops0 + 1);
}

/* ---------------------------------------------------------------------------------------- */
/* gather / first                                                                           */
/* ---------------------------------------------------------------------------------------- */

typedef struct {
    int mode;
    uint64_t delay_ms;
    ic_chan *ch;
    int64_t result;    /* "caller-provided storage" */
    int ran;
    int saw_cancel;
} thunk_env;

enum { T_OK, T_FAIL, T_SLEEP_LONG, T_RECV };

static int thunk(void *p) {
    thunk_env *e = p;
    int rc = 0;
    e->ran = 1;
    switch (e->mode) {
    case T_OK:
        ic_sleep_ms(e->delay_ms);
        e->result = 100 + (int64_t)e->delay_ms;
        break;
    case T_FAIL:
        ic_sleep_ms(e->delay_ms);
        e->result = -1;
        rc = 1;
        break;
    case T_SLEEP_LONG:
        if (ic_sleep_ms(LONG_MS)) rc = 2; /* interrupted: the Ichor code would raise */
        break;
    case T_RECV: {
        int64_t *got;
        if (ic_chan_recv(e->ch, &got) != IC_CHAN_OK) rc = 3;
        else free(got);
        break;
    }
    }
    e->saw_cancel = ic_task_cancelled();
    return rc;
}

static void test_gather(void) {
    ic_chan *never = ic_chan_new(sizeof(int64_t *), 0, drop_box);
    int64_t t0, elapsed;

    CHECK(ic_gather(NULL, 0) == IC_GATHER_OK);

    { /* everything succeeds */
        thunk_env e[4] = {{T_OK, 3, NULL, 0, 0, 0}, {T_OK, 0, NULL, 0, 0, 0},
                          {T_OK, 2, NULL, 0, 0, 0}, {T_OK, 1, NULL, 0, 0, 0}};
        ic_thunk th[4];
        for (int i = 0; i < 4; i++) th[i] = (ic_thunk){thunk, &e[i]};
        CHECK(ic_gather(th, 4) == IC_GATHER_OK);
        CHECK(e[0].result == 103 && e[1].result == 100 && e[2].result == 102 && e[3].result == 101);
        for (int i = 0; i < 4; i++) CHECK(e[i].ran && !e[i].saw_cancel);
    }
    { /* one fails: the rest are cancelled, all are awaited, its index is returned */
        thunk_env e[4] = {{T_SLEEP_LONG, 0, NULL, 0, 0, 0}, {T_FAIL, 30, NULL, 0, 0, 0},
                          {T_RECV, 0, never, 0, 0, 0}, {T_OK, 0, NULL, 0, 0, 0}};
        ic_thunk th[4];
        for (int i = 0; i < 4; i++) th[i] = (ic_thunk){thunk, &e[i]};
        t0 = now_ms();
        CHECK(ic_gather(th, 4) == 1);
        elapsed = now_ms() - t0;
        CHECK(elapsed < PROMPT_MS);
        for (int i = 0; i < 4; i++) CHECK(e[i].ran);
        CHECK(e[0].saw_cancel && e[2].saw_cancel); /* woken out of sleep / recv */
        CHECK(e[1].result == -1 && e[3].result == 100);
        CHECK(!ic_task_cancelled());
    }
    { /* a single failing thunk */
        thunk_env e = {T_FAIL, 0, NULL, 0, 0, 0};
        ic_thunk th = {thunk, &e};
        CHECK(ic_gather(&th, 1) == 0);
    }
    ic_chan_release(never);
}

static void test_first(void) {
    ic_chan *never = ic_chan_new(sizeof(int64_t *), 0, drop_box);
    int64_t t0, elapsed;
    { /* one fast thunk, several slow ones */
        thunk_env e[4] = {{T_SLEEP_LONG, 0, NULL, 0, 0, 0}, {T_OK, 20, NULL, 0, 0, 0},
                          {T_RECV, 0, never, 0, 0, 0}, {T_SLEEP_LONG, 0, NULL, 0, 0, 0}};
        ic_thunk th[4];
        for (int i = 0; i < 4; i++) th[i] = (ic_thunk){thunk, &e[i]};
        t0 = now_ms();
        CHECK(ic_first(th, 4) == 1);
        elapsed = now_ms() - t0;
        CHECK(elapsed < PROMPT_MS);
        CHECK(e[1].result == 120);
        for (int i = 0; i < 4; i++) CHECK(e[i].ran);
        CHECK(e[0].saw_cancel && e[2].saw_cancel && e[3].saw_cancel);
    }
    { /* a failing return value is not special for `first` */
        thunk_env e[2] = {{T_SLEEP_LONG, 0, NULL, 0, 0, 0}, {T_FAIL, 5, NULL, 0, 0, 0}};
        ic_thunk th[2] = {{thunk, &e[0]}, {thunk, &e[1]}};
        CHECK(ic_first(th, 2) == 1);
    }
    { /* a single thunk */
        thunk_env e = {T_OK, 0, NULL, 0, 0, 0};
        ic_thunk th = {thunk, &e};
        CHECK(ic_first(&th, 1) == 0 && e.result == 100);
    }
    ic_chan_release(never);
}

static void cancelled_gather_task(void *p) {
    ptrdiff_t *out = p;
    thunk_env e[2] = {{T_SLEEP_LONG, 0, NULL, 0, 0, 0}, {T_SLEEP_LONG, 0, NULL, 0, 0, 0}};
    ic_thunk th[2] = {{thunk, &e[0]}, {thunk, &e[1]}};
    *out = ic_gather(th, 2); /* blocks until this task is cancelled from outside */
    CHECK(e[0].saw_cancel && e[1].saw_cancel);
    CHECK(ic_task_cancelled());
}

static void test_cancel_reaches_gather(void) {
    ic_group g;
    ptrdiff_t result = -2;
    int64_t t0;
    ic_group_init(&g);
    ic_group_spawn(&g, cancelled_gather_task, &result);
    ic_sleep_ms(50);
    t0 = now_ms();
    ic_group_cancel(&g);
    ic_group_wait(&g);
    CHECK(now_ms() - t0 < PROMPT_MS);
    CHECK(result == 0 || result == 1);
}

/* ---------------------------------------------------------------------------------------- */
/* channels                                                                                 */
/* ---------------------------------------------------------------------------------------- */

typedef struct {
    ic_chan *ch;
    ic_atomic sent;
    int n;
} producer_env;

static void counting_producer(void *p) {
    producer_env *e = p;
    for (int i = 0; i < e->n; i++) {
        int64_t v = i;
        CHECK(ic_chan_send(e->ch, &v) == IC_CHAN_OK);
        ic_atomic_add(&e->sent, 1);
    }
}

static void test_bounded_backpressure(void) {
    enum { CAP = 3, N = 50 };
    ic_group g;
    producer_env env;
    int64_t t0;
    env.ch = ic_chan_new(sizeof(int64_t), CAP, NULL);
    env.n = N;
    ic_atomic_init(&env.sent, 0);

    ic_group_init(&g);
    ic_group_spawn(&g, counting_producer, &env);

    /* The producer fills the channel ... */
    t0 = now_ms();
    while (ic_atomic_load(&env.sent) < CAP) {
        CHECK(now_ms() - t0 < 10000);
        ic_sleep_ms(1);
    }
    /* ... and then it is stuck in send until somebody receives. */
    ic_sleep_ms(50);
    CHECK(ic_atomic_load(&env.sent) == CAP);

    for (int64_t i = 0; i < N; i++) {
        int64_t v = -1;
        /* completed sends can never be more than CAP ahead of completed receives */
        CHECK(ic_atomic_load(&env.sent) <= i + CAP);
        if (i < 5) ic_sleep_ms(2); /* a slow consumer: the producer has to wait for us */
        CHECK(ic_chan_recv(env.ch, &v) == IC_CHAN_OK);
        CHECK(v == i); /* FIFO */
    }
    ic_group_wait(&g);
    CHECK(ic_atomic_load(&env.sent) == N);
    {
        int64_t v;
        CHECK(ic_chan_try_recv(env.ch, &v) == IC_CHAN_EMPTY);
    }
    ic_chan_release(env.ch);
}

enum { MP_PRODUCERS = 4, MP_CONSUMERS = 4, MP_ITEMS = 5000 };

typedef struct {
    ic_chan *ch;
    int id;
} mp_producer;

typedef struct {
    ic_chan *ch;
    int64_t count;
    int64_t sum;
} mp_consumer;

static void mp_produce(void *p) {
    mp_producer *e = p;
    for (int64_t i = 0; i < MP_ITEMS; i++) {
        int64_t v = (int64_t)e->id * 1000000 + i;
        CHECK(ic_chan_send(e->ch, &v) == IC_CHAN_OK);
    }
}

static void mp_consume(void *p) {
    mp_consumer *e = p;
    int64_t last[MP_PRODUCERS];
    int64_t v;
    for (int i = 0; i < MP_PRODUCERS; i++) last[i] = -1;
    while (ic_chan_recv(e->ch, &v) == IC_CHAN_OK) {
        int id = (int)(v / 1000000);
        int64_t seq = v % 1000000;
        CHECK(id >= 0 && id < MP_PRODUCERS);
        CHECK(seq > last[id]); /* FIFO per producer, as seen by any one consumer */
        last[id] = seq;
        e->count++;
        e->sum += v;
    }
}

static void mpmc(size_t capacity) {
    ic_group producers, consumers;
    mp_producer pe[MP_PRODUCERS];
    mp_consumer ce[MP_CONSUMERS];
    ic_chan *ch = ic_chan_new(sizeof(int64_t), capacity, NULL);
    int64_t count = 0, sum = 0, want_sum = 0;

    ic_group_init(&consumers);
    ic_group_init(&producers);
    for (int i = 0; i < MP_CONSUMERS; i++) {
        ce[i] = (mp_consumer){ch, 0, 0};
        ic_group_spawn(&consumers, mp_consume, &ce[i]);
    }
    for (int i = 0; i < MP_PRODUCERS; i++) {
        pe[i] = (mp_producer){ch, i};
        ic_group_spawn(&producers, mp_produce, &pe[i]);
    }
    ic_group_wait(&producers);
    ic_chan_close(ch); /* consumers drain what is left, then see CLOSED */
    ic_group_wait(&consumers);

    for (int i = 0; i < MP_CONSUMERS; i++) {
        count += ce[i].count;
        sum += ce[i].sum;
    }
    for (int64_t id = 0; id < MP_PRODUCERS; id++)
        for (int64_t i = 0; i < MP_ITEMS; i++) want_sum += id * 1000000 + i;
    CHECK(count == (int64_t)MP_PRODUCERS * MP_ITEMS);
    CHECK(sum == want_sum);
    ic_chan_release(ch);
}

static void test_mpmc_totals(void) {
    mpmc(0);
    mpmc(1);
    mpmc(16);
}

static void test_close_semantics(void) {
    int64_t v, out = -1;
    { /* drain after close, then CLOSED; send after close is refused */
        ic_chan *ch = ic_chan_new(sizeof(int64_t), 0, NULL);
        CHECK(ic_chan_try_recv(ch, &out) == IC_CHAN_EMPTY);
        for (v = 1; v <= 3; v++) CHECK(ic_chan_send(ch, &v) == IC_CHAN_OK);
        ic_chan_close(ch);
        ic_chan_close(ch); /* idempotent */
        v = 99;
        CHECK(ic_chan_send(ch, &v) == IC_CHAN_CLOSED);
        CHECK(ic_chan_recv(ch, &out) == IC_CHAN_OK && out == 1);
        CHECK(ic_chan_try_recv(ch, &out) == IC_CHAN_OK && out == 2);
        CHECK(ic_chan_recv(ch, &out) == IC_CHAN_OK && out == 3);
        out = -5;
        CHECK(ic_chan_recv(ch, &out) == IC_CHAN_CLOSED && out == -5);
        CHECK(ic_chan_try_recv(ch, &out) == IC_CHAN_CLOSED && out == -5);
        CHECK(ic_chan_recv(ch, &out) == IC_CHAN_CLOSED);
        ic_chan_release(ch);
    }
    { /* close wakes blocked receivers and blocked senders */
        ic_group g;
        ic_chan *empty = ic_chan_new(sizeof(int64_t *), 0, drop_box);
        ic_chan *full = ic_chan_new(sizeof(int64_t *), 2, drop_box);
        chan_op r[3] = {{empty, -1, 0}, {empty, -1, 0}, {empty, -1, 0}};
        chan_op s[2] = {{full, -1, 21}, {full, -1, 22}};
        int64_t *b, *got;
        int64_t t0, elapsed;
        b = box(1);
        CHECK(ic_chan_send(full, &b) == IC_CHAN_OK);
        b = box(2);
        CHECK(ic_chan_send(full, &b) == IC_CHAN_OK);

        ic_group_init(&g);
        for (int i = 0; i < 3; i++) ic_group_spawn(&g, blocked_recv_task, &r[i]);
        for (int i = 0; i < 2; i++) ic_group_spawn(&g, blocked_send_task, &s[i]);
        ic_sleep_ms(50);
        t0 = now_ms();
        ic_chan_close(empty);
        ic_chan_close(full);
        ic_group_wait(&g);
        elapsed = now_ms() - t0;
        CHECK(elapsed < PROMPT_MS);
        for (int i = 0; i < 3; i++) CHECK(r[i].rc == IC_CHAN_CLOSED);
        for (int i = 0; i < 2; i++) CHECK(s[i].rc == IC_CHAN_CLOSED);

        /* what was queued before the close is still delivered, in order */
        CHECK(ic_chan_recv(full, &got) == IC_CHAN_OK && *got == 1);
        free(got);
        CHECK(ic_chan_recv(full, &got) == IC_CHAN_OK && *got == 2);
        free(got);
        CHECK(ic_chan_recv(full, &got) == IC_CHAN_CLOSED);
        ic_chan_release(empty);
        ic_chan_release(full);
    }
}

/* A receiver that has been picked to take an element may be cancelled at the same moment
 * (and likewise a sender picked to use a free slot).  The element must still reach somebody:
 * either the cancelled task takes it on its way out, or the other blocked task gets it. */
typedef struct {
    ic_chan *ch;
    ic_chan *done;
    int rc;
} relay_env;

static void relay_recv_task(void *p) {
    relay_env *e = p;
    int64_t v = 0;
    e->rc = ic_chan_recv(e->ch, &v);
    if (e->rc == IC_CHAN_OK) CHECK(ic_chan_send(e->done, &v) == IC_CHAN_OK);
}

static void relay_send_task(void *p) {
    relay_env *e = p;
    int64_t v = 2;
    e->rc = ic_chan_send(e->ch, &v);
}

static void test_wakeup_not_lost_to_cancelled_task(void) {
    for (int round = 0; round < 300; round++) {
        ic_group victims, others;
        ic_chan *ch = ic_chan_new(sizeof(int64_t), 1, NULL);
        ic_chan *done = ic_chan_new(sizeof(int64_t), 0, NULL);
        relay_env a = {ch, done, -1}, b = {ch, done, -1};
        int64_t v = 1, got = 0;

        /* receivers: `a` is cancelled just as an element arrives */
        ic_group_init(&victims);
        ic_group_init(&others);
        ic_group_spawn(&victims, relay_recv_task, &a);
        ic_group_spawn(&others, relay_recv_task, &b);
        if (round % 3) ic_sleep_ms(1);
        if (round & 1) {
            ic_group_cancel(&victims);
            CHECK(ic_chan_send(ch, &v) == IC_CHAN_OK);
        } else {
            CHECK(ic_chan_send(ch, &v) == IC_CHAN_OK);
            ic_group_cancel(&victims);
        }
        CHECK(ic_chan_recv(done, &got) == IC_CHAN_OK && got == 1); /* somebody received it */
        ic_chan_close(ch);
        ic_group_wait(&victims);
        ic_group_wait(&others);
        CHECK((a.rc == IC_CHAN_OK) != (b.rc == IC_CHAN_OK)); /* exactly one of them */
        ic_chan_release(ch);

        /* senders: the channel is full; `a` is cancelled just as a slot frees up */
        ch = ic_chan_new(sizeof(int64_t), 1, NULL);
        a = (relay_env){ch, done, -1};
        b = (relay_env){ch, done, -1};
        CHECK(ic_chan_send(ch, &v) == IC_CHAN_OK);
        ic_group_init(&victims);
        ic_group_init(&others);
        ic_group_spawn(&victims, relay_send_task, &a);
        ic_group_spawn(&others, relay_send_task, &b);
        if (round % 3) ic_sleep_ms(1);
        if (round & 1) {
            ic_group_cancel(&victims);
            CHECK(ic_chan_recv(ch, &got) == IC_CHAN_OK && got == 1);
        } else {
            CHECK(ic_chan_recv(ch, &got) == IC_CHAN_OK && got == 1);
            ic_group_cancel(&victims);
        }
        CHECK(ic_chan_recv(ch, &got) == IC_CHAN_OK && got == 2); /* somebody used the slot */
        ic_chan_close(ch);
        ic_group_wait(&victims);
        ic_group_wait(&others);
        CHECK(a.rc == IC_CHAN_OK || b.rc == IC_CHAN_OK);
        ic_chan_release(ch);
        ic_chan_release(done);
    }
}

static void test_fifo_across_growth(void) {
    /* Interleave sends and receives so the ring buffer is wrapped whenever it has to grow. */
    ic_chan *ch = ic_chan_new(sizeof(int64_t), 0, NULL);
    int64_t next_in = 0, next_out = 0, out;
    uint64_t x = 88172645463325252u;
    for (int round = 0; round < 2000; round++) {
        x ^= x << 13, x ^= x >> 7, x ^= x << 17;
        for (uint64_t i = 0; i < x % 23; i++) {
            CHECK(ic_chan_send(ch, &next_in) == IC_CHAN_OK);
            next_in++;
        }
        for (uint64_t i = 0; i < (x >> 8) % 19 && next_out < next_in; i++) {
            CHECK(ic_chan_recv(ch, &out) == IC_CHAN_OK && out == next_out);
            next_out++;
        }
    }
    while (next_out < next_in) {
        CHECK(ic_chan_try_recv(ch, &out) == IC_CHAN_OK && out == next_out);
        next_out++;
    }
    CHECK(ic_chan_try_recv(ch, &out) == IC_CHAN_EMPTY);
    ic_chan_release(ch);

    { /* a bounded channel whose buffer grows up to a capacity that is not a power of two */
        ic_chan *b = ic_chan_new(sizeof(int64_t), 11, NULL);
        int64_t in = 0, expect = 0;
        for (int i = 0; i < 8; i++, in++) CHECK(ic_chan_send(b, &in) == IC_CHAN_OK);
        for (int i = 0; i < 5; i++, expect++) CHECK(ic_chan_recv(b, &out) == IC_CHAN_OK && out == expect);
        for (int i = 0; i < 8; i++, in++) CHECK(ic_chan_send(b, &in) == IC_CHAN_OK); /* 11 queued */
        for (; expect < in; expect++) CHECK(ic_chan_recv(b, &out) == IC_CHAN_OK && out == expect);
        ic_chan_release(b);
    }
}

static int64_t g_drop_order[64];
static int g_drop_n;

static void drop_recording(void *elem) {
    int64_t *p;
    memcpy(&p, elem, sizeof p);
    CHECK(g_drop_n < 64);
    g_drop_order[g_drop_n++] = *p;
    free(p);
}

static int g_unit_drops;
static void drop_unit(void *elem) {
    CHECK(elem != NULL);
    g_unit_drops++;
}

typedef struct {
    ic_chan *ch; /* borrowed from the test */
    int id;
} handle_env;

static void handle_task(void *p) {
    handle_env *e = p;
    ic_chan *mine = ic_chan_retain(e->ch); /* `clone()` */
    for (int i = 0; i < 5; i++) {
        int64_t *v = box(e->id * 10 + i);
        CHECK(ic_chan_send(mine, &v) == IC_CHAN_OK);
    }
    ic_chan_release(mine);
}

static void test_refcount_release_with_pending(void) {
    { /* pending elements are dropped oldest first, exactly once */
        ic_chan *ch = ic_chan_new(sizeof(int64_t *), 0, drop_recording);
        ic_chan *other = ic_chan_retain(ch);
        int64_t *v, *got;
        CHECK(other == ch);
        for (int64_t i = 0; i < 6; i++) {
            v = box(i);
            CHECK(ic_chan_send(ch, &v) == IC_CHAN_OK);
        }
        for (int64_t i = 0; i < 4; i++) { /* move the ring's head so the rest wraps */
            CHECK(ic_chan_recv(other, &got) == IC_CHAN_OK && *got == i);
            free(got);
        }
        for (int64_t i = 6; i < 14; i++) {
            v = box(i);
            CHECK(ic_chan_send(ch, &v) == IC_CHAN_OK);
        }
        g_drop_n = 0;
        ic_chan_release(ch);
        CHECK(g_drop_n == 0); /* `other` still holds it */
        ic_chan_release(other);
        CHECK(g_drop_n == 10);
        for (int i = 0; i < 10; i++) CHECK(g_drop_order[i] == 4 + i);
    }
    { /* handles retained and released by many tasks; the last release frees everything */
        enum { N = 8 };
        ic_group g;
        handle_env env[N];
        ic_chan *ch = ic_chan_new(sizeof(int64_t *), 0, drop_box);
        int64_t drops0 = ic_atomic_load(&g_drops);
        ic_group_init(&g);
        for (int i = 0; i < N; i++) {
            env[i] = (handle_env){ch, i};
            ic_group_spawn(&g, handle_task, &env[i]);
        }
        ic_group_wait(&g);
        CHECK(ic_atomic_load(&g_drops) == drops0);
        ic_chan_release(ch);
        CHECK(ic_atomic_load(&g_drops) == drops0 + N * 5);
    }
    { /* a closed channel still owns, and finally drops, what was queued */
        ic_chan *ch = ic_chan_new(sizeof(int64_t *), 4, drop_box);
        int64_t drops0 = ic_atomic_load(&g_drops);
        int64_t *v = box(1);
        CHECK(ic_chan_send(ch, &v) == IC_CHAN_OK);
        ic_chan_close(ch);
        ic_chan_release(ch);
        CHECK(ic_atomic_load(&g_drops) == drops0 + 1);
    }
    { /* zero-size elements: the channel only counts */
        ic_chan *ch = ic_chan_new(0, 2, drop_unit);
        CHECK(ic_chan_send(ch, NULL) == IC_CHAN_OK);
        CHECK(ic_chan_send(ch, NULL) == IC_CHAN_OK);
        CHECK(ic_chan_recv(ch, NULL) == IC_CHAN_OK);
        CHECK(ic_chan_send(ch, NULL) == IC_CHAN_OK);
        CHECK(ic_chan_try_recv(ch, NULL) == IC_CHAN_OK);
        CHECK(ic_chan_try_recv(ch, NULL) == IC_CHAN_OK);
        CHECK(ic_chan_try_recv(ch, NULL) == IC_CHAN_EMPTY);
        CHECK(ic_chan_send(ch, NULL) == IC_CHAN_OK);
        CHECK(ic_chan_send(ch, NULL) == IC_CHAN_OK);
        g_unit_drops = 0;
        ic_chan_release(ch);
        CHECK(g_unit_drops == 2);
    }
    { /* no drop callback, nothing pending */
        ic_chan *ch = ic_chan_new(sizeof(int), 0, NULL);
        int v = 5;
        CHECK(ic_chan_send(ch, &v) == IC_CHAN_OK);
        ic_chan_release(ch);
    }
}

/* ---------------------------------------------------------------------------------------- */
/* mutex cell, atomic, panics                                                               */
/* ---------------------------------------------------------------------------------------- */

static void atomic_hammer(void *p) {
    ic_atomic *a = p;
    for (int i = 0; i < 2000; i++) ic_atomic_add(a, 3);
    for (int i = 0; i < 2000; i++) ic_atomic_add(a, -1);
}

static void test_atomic(void) {
    ic_group g;
    ic_atomic a;
    ic_atomic_init(&a, 5);
    CHECK(ic_atomic_load(&a) == 5);
    CHECK(ic_atomic_add(&a, 2) == 7); /* returns the new value */
    CHECK(ic_atomic_add(&a, -10) == -3);
    ic_atomic_store(&a, INT64_MAX - 1);
    CHECK(ic_atomic_add(&a, 1) == INT64_MAX);
    ic_atomic_store(&a, INT64_MIN + 1);
    CHECK(ic_atomic_add(&a, -1) == INT64_MIN);
    CHECK(ic_atomic_add(&a, 0) == INT64_MIN);

    ic_atomic_store(&a, 0);
    ic_group_init(&g);
    for (int i = 0; i < 8; i++) ic_group_spawn(&g, atomic_hammer, &a);
    ic_group_wait(&g);
    CHECK(ic_atomic_load(&a) == 8 * 2000 * 2);
}

typedef struct {
    ic_mutex *m;
    ic_atomic entered;
} hold_env;

static void lock_contender(void *p) {
    hold_env *e = p;
    int64_t *v = ic_mutex_lock(e->m); /* held by the main thread: must wait, not panic */
    ic_atomic_store(&e->entered, 1);
    *v = 2;
    ic_mutex_unlock(e->m);
}

static void test_mutex_blocks_other_tasks(void) {
    ic_group g;
    hold_env env;
    int64_t *v;
    env.m = ic_mutex_new(sizeof(int64_t));
    ic_atomic_init(&env.entered, 0);

    v = ic_mutex_lock(env.m);
    CHECK(v == ic_mutex_value(env.m));
    *v = 1;
    ic_group_init(&g);
    ic_group_spawn(&g, lock_contender, &env);
    ic_sleep_ms(50);
    CHECK(ic_atomic_load(&env.entered) == 0); /* still locked out */
    CHECK(*v == 1);
    ic_mutex_unlock(env.m);
    ic_group_wait(&g);
    CHECK(ic_atomic_load(&env.entered) == 1);

    v = ic_mutex_lock(env.m); /* lock, unlock, lock again by the same thread is fine */
    CHECK(*v == 2);
    ic_mutex_unlock(env.m);
    ic_mutex_free(env.m);

    env.m = ic_mutex_new(0); /* no payload */
    ic_mutex_lock(env.m);
    ic_mutex_unlock(env.m);
    ic_mutex_free(env.m);
}

/* The scenarios below are expected to panic; each runs in a child process. */
static void relock_in_task(void *p) {
    ic_mutex *m = p;
    ic_mutex_lock(m);
    ic_mutex_lock(m);
}

static int child_main(const char *what) {
    if (strcmp(what, "relock") == 0) {
        ic_mutex *m = ic_mutex_new(8);
        ic_mutex_lock(m);
        ic_mutex_lock(m);
    } else if (strcmp(what, "relock-in-task") == 0) {
        ic_group g;
        ic_mutex *m = ic_mutex_new(8);
        ic_group_init(&g);
        ic_group_spawn(&g, relock_in_task, m);
        ic_group_wait(&g);
    } else if (strcmp(what, "unlock-not-held") == 0) {
        ic_mutex *m = ic_mutex_new(8);
        ic_mutex_unlock(m);
    } else if (strcmp(what, "free-locked") == 0) {
        ic_mutex *m = ic_mutex_new(8);
        ic_mutex_lock(m);
        ic_mutex_free(m);
    } else if (strcmp(what, "atomic-overflow") == 0) {
        ic_atomic a;
        ic_atomic_init(&a, INT64_MAX);
        ic_atomic_add(&a, 1);
    } else if (strcmp(what, "atomic-underflow") == 0) {
        ic_atomic a;
        ic_atomic_init(&a, INT64_MIN);
        ic_atomic_add(&a, -1);
    } else if (strcmp(what, "first-empty") == 0) {
        ic_first(NULL, 0);
    }
    fprintf(stderr, "child scenario %s did not panic\n", what);
    return 0;
}

static void expect_panic(const char *what, const char *message) {
    int fds[2];
    pid_t pid;
    char buf[4096];
    size_t len = 0;
    int status = 0;
    char want[256];

    CHECK(pipe(fds) == 0);
    fflush(NULL);
    pid = fork();
    CHECK(pid >= 0);
    if (pid == 0) {
        dup2(fds[1], 2);
        close(fds[0]);
        close(fds[1]);
        /* A panic exits without unwinding, so "leaks" at that point mean nothing. */
        setenv("ASAN_OPTIONS", "detect_leaks=0", 1);
        execl(g_self, g_self, "--child", what, (char *)NULL);
        _exit(127);
    }
    close(fds[1]);
    for (;;) {
        ssize_t n = read(fds[0], buf + len, sizeof buf - 1 - len);
        if (n <= 0) break;
        len += (size_t)n;
        if (len == sizeof buf - 1) break;
    }
    buf[len] = '\0';
    close(fds[0]);
    CHECK(waitpid(pid, &status, 0) == pid);

    snprintf(want, sizeof want, "panic: %s\n", message);
    if (!WIFEXITED(status) || WEXITSTATUS(status) != 70 || strstr(buf, want) == NULL) {
        fprintf(stderr, "scenario %s: wanted exit status 70 and \"%s\"; wait status 0x%x, stderr:\n%s\n",
                what, message, (unsigned)status, buf);
        exit(1);
    }
}

static void test_panics(void) {
    expect_panic("relock", "Mutex is already locked by this task");
    expect_panic("relock-in-task", "Mutex is already locked by this task");
    expect_panic("unlock-not-held", "Mutex unlocked by a task that does not hold it");
    expect_panic("free-locked", "Mutex freed while locked");
    expect_panic("atomic-overflow", "Atomic.add overflow");
    expect_panic("atomic-underflow", "Atomic.add overflow");
    expect_panic("first-empty", "first with no expressions");
}

/* ---------------------------------------------------------------------------------------- */
/* stress                                                                                   */
/* ---------------------------------------------------------------------------------------- */

static ic_atomic g_sent, g_received, g_leaf_wakes;
static ic_mutex *g_tally; /* payload: int64 count of finished scenarios */

static uint64_t rng_next(uint64_t *s) {
    uint64_t x = *s;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    return *s = x;
}

typedef struct {
    ic_chan *ch;
    int n;
} pipe_env;

static void stress_producer(void *p) {
    pipe_env *e = p;
    ic_chan *ch = ic_chan_retain(e->ch);
    for (int i = 0; i < e->n; i++) {
        int64_t *v = box(i);
        if (ic_chan_send(ch, &v) != IC_CHAN_OK) {
            free(v);
            break;
        }
        ic_atomic_add(&g_sent, 1);
    }
    ic_chan_release(ch);
}

static void stress_consumer(void *p) {
    pipe_env *e = p;
    ic_chan *ch = ic_chan_retain(e->ch);
    int64_t *v;
    while (ic_chan_recv(ch, &v) == IC_CHAN_OK) {
        free(v);
        ic_atomic_add(&g_received, 1);
    }
    ic_chan_release(ch);
}

/* Producers and consumers on one channel, ended in one of three ways. */
static void stress_pipeline(uint64_t *rng) {
    ic_group producers, consumers;
    pipe_env env;
    int np = 1 + (int)(rng_next(rng) % 3), nc = 1 + (int)(rng_next(rng) % 3);
    int how = (int)(rng_next(rng) % 3);
    env.ch = ic_chan_new(sizeof(int64_t *), (size_t)(rng_next(rng) % 4), drop_box);
    env.n = 50 + (int)(rng_next(rng) % 200);

    ic_group_init(&producers);
    ic_group_init(&consumers);
    for (int i = 0; i < nc; i++) ic_group_spawn(&consumers, stress_consumer, &env);
    for (int i = 0; i < np; i++) ic_group_spawn(&producers, stress_producer, &env);

    if (how == 0) { /* orderly: everything produced is consumed */
        ic_group_wait(&producers);
        ic_chan_close(env.ch);
    } else if (how == 1) { /* cancel everybody mid-flight */
        ic_sleep_ms(rng_next(rng) % 3);
        ic_group_cancel(&consumers);
        ic_group_cancel(&producers);
    } else { /* close under their feet */
        ic_sleep_ms(rng_next(rng) % 3);
        ic_chan_close(env.ch);
    }
    ic_group_wait(&producers);
    ic_group_wait(&consumers);
    ic_chan_release(env.ch); /* drops whatever nobody received */
}

typedef struct {
    ic_chan *never;
    int depth;
} nest_env;

static void stress_nest(void *p) {
    nest_env *e = p;
    if (e->depth == 0) {
        int64_t *v;
        /* Blocks "forever"; only cancellation arriving from some ancestor gets us out. */
        if (ic_atomic_add(&g_leaf_wakes, 1) & 1) CHECK(ic_sleep_ms(LONG_MS));
        else CHECK(ic_chan_recv(e->never, &v) == IC_CHAN_CLOSED);
        CHECK(ic_task_cancelled());
    } else {
        ic_group g;
        nest_env child = *e;
        child.depth--;
        ic_group_init(&g);
        ic_group_spawn(&g, stress_nest, &child);
        ic_group_spawn(&g, stress_nest, &child);
        ic_group_wait(&g);
    }
}

/* A small tree of nested groups whose leaves all block; cancel the root at a random moment
 * (sometimes before the tree has finished growing). */
static void stress_nested_cancel(uint64_t *rng) {
    ic_group g;
    nest_env env;
    int64_t t0;
    env.never = ic_chan_new(sizeof(int64_t *), 0, drop_box);
    env.depth = 1 + (int)(rng_next(rng) % 2);
    ic_group_init(&g);
    ic_group_spawn(&g, stress_nest, &env);
    ic_group_spawn(&g, stress_nest, &env);
    ic_sleep_ms(rng_next(rng) % 3);
    t0 = now_ms();
    ic_group_cancel(&g);
    ic_group_wait(&g);
    CHECK(now_ms() - t0 < 20000);
    ic_chan_release(env.never);
}

static void stress_gather_first(uint64_t *rng) {
    ic_chan *never = ic_chan_new(sizeof(int64_t *), 0, drop_box);
    uint64_t delay = rng_next(rng) % 3;
    if (rng_next(rng) & 1) {
        /* Only thunk 1 can finish without being cancelled, so it is always the winner. */
        thunk_env e[3] = {{T_SLEEP_LONG, 0, NULL, 0, 0, 0}, {T_OK, delay, NULL, 0, 0, 0},
                          {T_RECV, 0, never, 0, 0, 0}};
        ic_thunk th[3] = {{thunk, &e[0]}, {thunk, &e[1]}, {thunk, &e[2]}};
        CHECK(ic_first(th, 3) == 1);
        CHECK(e[0].ran && e[1].ran && e[2].ran);
    } else {
        /* Thunks 0 and 3 fail only after being cancelled, i.e. after thunk 1 failed first. */
        thunk_env e[4] = {{T_SLEEP_LONG, 0, NULL, 0, 0, 0}, {T_FAIL, delay, NULL, 0, 0, 0},
                          {T_OK, 0, NULL, 0, 0, 0}, {T_RECV, 0, never, 0, 0, 0}};
        ic_thunk th[4] = {{thunk, &e[0]}, {thunk, &e[1]}, {thunk, &e[2]}, {thunk, &e[3]}};
        CHECK(ic_gather(th, 4) == 1);
        CHECK(e[0].ran && e[1].ran && e[2].ran && e[3].ran);
    }
    ic_chan_release(never);
}

typedef struct {
    uint64_t seed;
    int64_t deadline;
} driver_env;

static void stress_driver(void *p) {
    driver_env *e = p;
    uint64_t rng = e->seed;
    while (now_ms() < e->deadline) {
        int64_t *tally;
        switch (rng_next(&rng) % 3) {
        case 0: stress_pipeline(&rng); break;
        case 1: stress_nested_cancel(&rng); break;
        default: stress_gather_first(&rng); break;
        }
        CHECK(!ic_task_cancelled()); /* nobody cancels the drivers */
        tally = ic_mutex_lock(g_tally);
        *tally += 1;
        ic_mutex_unlock(g_tally);
    }
}

static void test_stress(void) {
    enum { DRIVERS = 4 };
    ic_group g;
    driver_env env[DRIVERS];
    const char *ms_env = getenv("IC_STRESS_MS");
    int64_t ms = ms_env ? atoll(ms_env) : 3000;
    int64_t drops0 = ic_atomic_load(&g_drops);
    int64_t scenarios;

    ic_atomic_init(&g_sent, 0);
    ic_atomic_init(&g_received, 0);
    ic_atomic_init(&g_leaf_wakes, 0);
    g_tally = ic_mutex_new(sizeof(int64_t));

    ic_group_init(&g);
    for (int i = 0; i < DRIVERS; i++) {
        env[i].seed = 0x9E3779B97F4A7C15u * (uint64_t)(i + 1);
        env[i].deadline = now_ms() + ms;
        ic_group_spawn(&g, stress_driver, &env[i]);
    }
    ic_group_wait(&g);

    scenarios = *(int64_t *)ic_mutex_lock(g_tally);
    ic_mutex_unlock(g_tally);
    ic_mutex_free(g_tally);

    /* Every element that a send accepted was either received or dropped with its channel. */
    CHECK(ic_atomic_load(&g_sent) ==
          ic_atomic_load(&g_received) + (ic_atomic_load(&g_drops) - drops0));
    CHECK(scenarios > 0);
    printf("     stress: %lld scenarios, %lld elements sent, %lld received, %lld dropped, "
           "%lld blocked leaves cancelled\n",
           (long long)scenarios, (long long)ic_atomic_load(&g_sent),
           (long long)ic_atomic_load(&g_received),
           (long long)(ic_atomic_load(&g_drops) - drops0),
           (long long)ic_atomic_load(&g_leaf_wakes));
}

/* ---------------------------------------------------------------------------------------- */

typedef struct {
    const char *name;
    void (*fn)(void);
} test_case;

static const test_case TESTS[] = {
    {"group: many tasks, mutex cell, atomic", test_group_many_tasks},
    {"group: spawn while the owner waits", test_group_spawn_while_waiting},
    {"group: nested groups", test_group_nested},
    {"sleep: full duration when not cancelled", test_sleep_uncancelled},
    {"cancel: wakes sleepers, propagates into nested and later groups", test_cancel_wakes_sleepers_and_propagates},
    {"cancel: wakes blocked channel send and recv", test_cancel_wakes_channel_ops},
    {"cancel: channel operations of an already cancelled task", test_already_cancelled_channel_ops},
    {"gather: success, failure cancels the rest", test_gather},
    {"gather: cancelled from outside", test_cancel_reaches_gather},
    {"first: one fast, several slow", test_first},
    {"channel: bounded back-pressure", test_bounded_backpressure},
    {"channel: multi-producer multi-consumer totals", test_mpmc_totals},
    {"channel: close semantics", test_close_semantics},
    {"channel: wake-up not lost to a cancelled task", test_wakeup_not_lost_to_cancelled_task},
    {"channel: FIFO across buffer growth", test_fifo_across_growth},
    {"channel: refcount, release with pending elements", test_refcount_release_with_pending},
    {"atomic: load, store, add", test_atomic},
    {"mutex: excludes other tasks", test_mutex_blocks_other_tasks},
    {"panics: re-entrant lock and other misuse (exit status 70)", test_panics},
    {"stress", test_stress},
};

int main(int argc, char **argv) {
    size_t n = sizeof TESTS / sizeof TESTS[0];
    g_self = argv[0];
    if (argc == 3 && strcmp(argv[1], "--child") == 0) return child_main(argv[2]);

    alarm(300); /* a deadlock must fail the run, not hang it */
    ic_atomic_init(&g_drops, 0);
    for (size_t i = 0; i < n; i++) {
        if (argc == 2 && strstr(TESTS[i].name, argv[1]) == NULL) continue;
        int64_t t0 = now_ms();
        TESTS[i].fn();
        printf("ok   %s (%lld ms)\n", TESTS[i].name, (long long)(now_ms() - t0));
        fflush(stdout);
    }
    printf("ic_task: all tests passed\n");
    return 0;
}
