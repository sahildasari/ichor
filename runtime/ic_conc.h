/*
 * ic_conc.h -- what generated programs need around ic_task.h: the cancellation-aware
 * `Clock.sleep`, the heap cell of `Atomic`, and the per-handler locks that serialise calls of
 * a capability handler made from several tasks (SPEC.md section 9).
 */
#ifndef IC_CONC_H
#define IC_CONC_H

#include "ic_task.h"

/* `Clock.sleep`: flushes stdout, then ic_sleep_ms (returns early when cancelled). */
void ic_conc_sleep(uint64_t ms);

ic_atomic *ic_atomic_new(int64_t v);
void ic_atomic_free(ic_atomic *a);

/* A recursive lock per handler address, created on first use and kept for the program. */
void ic_handler_lock(const void *handler);
void ic_handler_unlock(const void *handler);

#endif /* IC_CONC_H */
