/*
 * Memory for Ichor programs (ic_alloc / ic_realloc / ic_free in ic_rt.h).
 *
 * Blocks of up to IC_POOL_MAX bytes come from pools, larger ones from malloc. A pool serves one
 * size class (a multiple of 16 bytes) from runs of IC_POOL_RUN bytes, and all runs lie in one
 * reserved range of addresses: whether a block belongs to a pool is one comparison, and the
 * class of its run is one load from ic_pool_class.
 *
 * Each thread keeps two chains of free blocks per class, `cur` and `full`. Allocating and freeing
 * only touch `cur`. When it holds IC_POOL_CHAIN blocks it becomes `full`, and the previous `full`
 * goes to a list shared by all threads: a thread that frees what another one allocates cannot
 * collect more than two chains. A thread that ends hands over everything it has.
 *
 * The sanitizers have to see every block, so there the pools are off (IC_POOLS).
 */
#define _GNU_SOURCE
#include "ic_rt.h"
#include "ic_order.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

static _Noreturn void ic_out_of_memory(void) {
  ic_order_last('M');
  fputs("panic: out of memory\n", stderr);
  exit(70);
}

/* Large blocks: ask for 2 MiB pages, which take far fewer page faults and address lookups. */
#define IC_HUGE_PAGE ((uintptr_t)2 << 20)
static void ic_want_huge(void *p, uint64_t size) {
#if defined(MADV_HUGEPAGE) && IC_POOLS
  if (size < 2 * IC_HUGE_PAGE) return;
  uintptr_t from = ((uintptr_t)p + IC_HUGE_PAGE - 1) & ~(IC_HUGE_PAGE - 1);
  uintptr_t to = ((uintptr_t)p + (uintptr_t)size) & ~(IC_HUGE_PAGE - 1);
  if (from < to) (void)madvise((void *)from, to - from, MADV_HUGEPAGE); /* only a hint */
#else
  (void)p;
  (void)size;
#endif
}

void *ic_alloc_zeroed(uint64_t size) {
  void *p = calloc(size ? (size_t)size : 1, 1);
  if (!p) ic_out_of_memory();
  ic_want_huge(p, size);
  return p;
}

static void *ic_alloc_large(uint64_t size) {
  void *p = malloc(size ? (size_t)size : 1);
  if (!p) ic_out_of_memory();
  ic_want_huge(p, size);
  return p;
}

static void *ic_realloc_large(void *p, uint64_t size) {
  void *q = realloc(p, size ? (size_t)size : 1);
  if (!q) ic_out_of_memory();
  ic_want_huge(q, size);
  return q;
}

#if !IC_POOLS

void *ic_alloc_slow(uint64_t size) { return ic_alloc_large(size); }
void ic_free_slow(void *p) { free(p); }
void *ic_realloc(void *p, uint64_t size) { return ic_realloc_large(p, size); }

#else

#define IC_POOL_RANGE ((uintptr_t)1 << 36)
/* The first runs use ordinary pages: a small program should stay small. */
#define IC_POOL_SMALL_PAGES (2 * IC_HUGE_PAGE)

uintptr_t ic_pool_base = 0;
uintptr_t ic_pool_size = 0; /* 0: there is no range, and every block comes from malloc */
uint8_t ic_pool_class[IC_POOL_RANGE / IC_POOL_RUN];
_Thread_local ic_pool_local ic_pools[IC_POOL_CLASSES];

/* What all threads share. A free chain is linked through the second word of its first block; an
 * unfinished run stores the next one and its own end in its first 16 bytes. */
typedef struct ic_pool_rest {
  struct ic_pool_rest *next;
  char *end;
} ic_pool_rest;
static struct {
  pthread_mutex_t mu;
  ic_pool_block *chains;
  ic_pool_rest *rests;
} ic_pool_shared[IC_POOL_CLASSES];
static uintptr_t ic_pool_used = 0; /* bytes of the range handed out as runs; atomic */
static pthread_key_t ic_pool_key;
static _Thread_local bool ic_pool_registered = false;

static void ic_pool_share_chain(uint32_t c, ic_pool_block *chain) {
  pthread_mutex_lock(&ic_pool_shared[c].mu);
  chain->chain = ic_pool_shared[c].chains;
  ic_pool_shared[c].chains = chain;
  pthread_mutex_unlock(&ic_pool_shared[c].mu);
}

/* The end of a thread. */
static void ic_pool_hand_over(void *unused) {
  (void)unused;
  ic_pool_registered = false; /* a later destructor of this thread may still allocate */
  for (uint32_t c = 0; c < IC_POOL_CLASSES; c++) {
    ic_pool_local *l = &ic_pools[c];
    if (l->cur) ic_pool_share_chain(c, l->cur);
    if (l->full) ic_pool_share_chain(c, l->full);
    if (l->run < l->run_end) {
      ic_pool_rest *r = (ic_pool_rest *)(void *)l->run;
      r->end = l->run_end;
      pthread_mutex_lock(&ic_pool_shared[c].mu);
      r->next = ic_pool_shared[c].rests;
      ic_pool_shared[c].rests = r;
      pthread_mutex_unlock(&ic_pool_shared[c].mu);
    }
    *l = (ic_pool_local){0};
  }
}

__attribute__((constructor)) static void ic_pool_init(void) {
  for (uint32_t c = 0; c < IC_POOL_CLASSES; c++) pthread_mutex_init(&ic_pool_shared[c].mu, NULL);
  if (pthread_key_create(&ic_pool_key, ic_pool_hand_over) != 0) return;
  /* Only addresses: memory is used when a run is written to. If the system refuses (a limit on
   * the address space), malloc serves everything. */
  void *p = mmap(NULL, IC_POOL_RANGE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
  if (p == MAP_FAILED) return;
#ifdef MADV_HUGEPAGE
  uintptr_t from = ((uintptr_t)p + IC_POOL_SMALL_PAGES + IC_HUGE_PAGE - 1) & ~(IC_HUGE_PAGE - 1);
  (void)madvise((void *)from, (uintptr_t)p + IC_POOL_RANGE - from, MADV_HUGEPAGE);
#endif
  ic_pool_base = (uintptr_t)p;
  ic_pool_size = IC_POOL_RANGE;
}

/* `cur` is empty: other chains first, then the rest of a run, then a new one. */
static void *ic_pool_refill(uint32_t c) {
  ic_pool_local *l = &ic_pools[c];
  size_t size = ((size_t)c + 1) * 16;
  ic_pool_block *b = l->full;
  if (b) {
    l->full = NULL;
  } else if (l->run == l->run_end) {
    if (!ic_pool_registered) {
      ic_pool_registered = true;
      pthread_setspecific(ic_pool_key, &ic_pool_registered); /* any value: it runs the destructor */
    }
    pthread_mutex_lock(&ic_pool_shared[c].mu);
    b = ic_pool_shared[c].chains;
    if (b) {
      ic_pool_shared[c].chains = b->chain;
    } else if (ic_pool_shared[c].rests) {
      ic_pool_rest *r = ic_pool_shared[c].rests;
      ic_pool_shared[c].rests = r->next;
      l->run = (char *)r;
      l->run_end = r->end;
    }
    pthread_mutex_unlock(&ic_pool_shared[c].mu);
  }
  if (b) {
    /* a chain from a thread that ended may be shorter: `count` is only an upper bound */
    l->cur = b->next;
    l->count = IC_POOL_CHAIN - 1;
    return b;
  }
  if (l->run == l->run_end) {
    uintptr_t at = __atomic_fetch_add(&ic_pool_used, IC_POOL_RUN, __ATOMIC_RELAXED);
    if (at >= ic_pool_size) {
      __atomic_fetch_sub(&ic_pool_used, IC_POOL_RUN, __ATOMIC_RELAXED);
      return ic_alloc_large(size);
    }
    ic_pool_class[at / IC_POOL_RUN] = (uint8_t)c;
    l->run = (char *)(ic_pool_base + at);
    l->run_end = l->run + IC_POOL_RUN / size * size;
  }
  void *p = l->run;
  l->run += size;
  l->count = 0;
  return p;
}

void *ic_alloc_slow(uint64_t size) {
  if (size - 1 < IC_POOL_MAX && ic_pool_size != 0) return ic_pool_refill((uint32_t)((size - 1) / 16));
  return ic_alloc_large(size);
}

/* `cur` is as long as it may get. */
void ic_pool_rotate(uint32_t c) {
  ic_pool_local *l = &ic_pools[c];
  if (!ic_pool_registered) {
    ic_pool_registered = true;
    pthread_setspecific(ic_pool_key, &ic_pool_registered);
  }
  if (l->full) ic_pool_share_chain(c, l->full);
  l->full = l->cur;
  l->cur = NULL;
  l->count = 0;
}

void ic_free_slow(void *p) { free(p); }

void *ic_realloc(void *p, uint64_t size) {
  uintptr_t at = (uintptr_t)p - ic_pool_base;
  if (at >= ic_pool_size) return p ? ic_realloc_large(p, size) : ic_alloc(size);
  uint64_t old = ((uint64_t)ic_pool_class[at / IC_POOL_RUN] + 1) * 16;
  if (size <= old && size > old / 2) return p;
  void *q = ic_alloc(size);
  memcpy(q, p, (size_t)(old < size ? old : size));
  ic_free(p);
  return q;
}

#endif
