/* See ic_conc.h. */
#define _XOPEN_SOURCE 700
#include "ic_rt.h"
#include "ic_conc.h"
#include "ic_record.h"
#include "ic_order.h"

#include <stdio.h>
#include <stdlib.h>

void ic_conc_sleep(uint64_t ms) {
  fflush(stdout);
  if (ic_replaying()) return; /* the recorded clock already contains the pause */
  (void)ic_sleep_ms(ms);
}

ic_atomic *ic_atomic_new(int64_t v) {
  ic_atomic *a = ic_alloc(sizeof *a);
  ic_atomic_init(a, v);
  return a;
}

void ic_atomic_free(ic_atomic *a) { ic_free(a); }

/* ---- handler locks: a chained hash table from handler address to mutex ------------------ */

typedef struct ic_hlock {
  const void *handler;
  pthread_mutex_t mu;
  struct ic_hlock *next;
} ic_hlock;

#define IC_HLOCK_BUCKETS 256
static ic_hlock *ic_hlocks[IC_HLOCK_BUCKETS];
static pthread_mutex_t ic_hlocks_mu = PTHREAD_MUTEX_INITIALIZER;

static ic_hlock *ic_hlock_of(const void *handler) {
  size_t b = (size_t)(((uintptr_t)handler >> 4) % IC_HLOCK_BUCKETS);
  pthread_mutex_lock(&ic_hlocks_mu);
  ic_hlock *l = ic_hlocks[b];
  while (l && l->handler != handler) l = l->next;
  if (!l) {
    l = ic_alloc(sizeof *l);
    pthread_mutexattr_t attr;
    if (pthread_mutexattr_init(&attr) != 0 || pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_RECURSIVE) != 0 ||
        pthread_mutex_init(&l->mu, &attr) != 0)
      ic_panic("cannot create a mutex", "runtime");
    pthread_mutexattr_destroy(&attr);
    l->handler = handler;
    l->next = ic_hlocks[b];
    ic_hlocks[b] = l;
  }
  pthread_mutex_unlock(&ic_hlocks_mu);
  return l;
}

void ic_handler_lock(const void *handler) {
  bool replay = ic_order_replaying();
  ic_order_ready();
  if (replay) {
    ic_order_take("h");
    ic_order_lock(&ic_hlock_of(handler)->mu, 'h');
  } else {
    pthread_mutex_lock(&ic_hlock_of(handler)->mu);
  }
  if (replay) ic_order_pass();
  else ic_order_note('h'); /* while it is held: the next owner's event comes later */
}
void ic_handler_unlock(const void *handler) { pthread_mutex_unlock(&ic_hlock_of(handler)->mu); }
