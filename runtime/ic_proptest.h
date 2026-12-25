/*
 * Running `prop` items (SPEC.md section 11): the glue between generated code, the test runner
 * (ic_rt.h) and the tape engine (ic_tape.h).
 *
 * A compiled `prop` is a function that draws its arguments from a tape and runs the body. It
 * is executed inside a test case: ic_pt_check runs it many times and, if a case fails, shrinks
 * it and fails the surrounding test with a report.
 */
#ifndef IC_PROPTEST_H
#define IC_PROPTEST_H

#include "ic_rt.h"
#include "ic_tape.h"

typedef void (*ic_pt_body)(ic_tape *t);

/* Reads `--seed N` and `--cases N` from the command line of the test program. */
void ic_pt_args(int argc, char **argv);

/* Runs one property. Returns if every case passed; otherwise fails the current test. */
void ic_pt_check(const char *name, ic_pt_body body);

/* True while the minimal failing case is being run once more: the body then reports its
 * arguments with ic_pt_arg. */
bool ic_pt_reporting(void);
/* `name = shown`; takes ownership of `shown`. */
void ic_pt_arg(const char *name, ic_str shown);

/* `assume` failed: the current case does not count. */
void ic_pt_discard(void);

/* `x: T in a..b` / `a..=b`: the inclusive upper bound. Panics when the range is empty. */
int64_t ic_pt_range_i64(int64_t lo, int64_t hi, bool inclusive, const char *loc);
uint64_t ic_pt_range_u64(uint64_t lo, uint64_t hi, bool inclusive, const char *loc);

/* Text of a `str` / `char` in a counterexample: quoted, with escapes. */
void ic_pt_show_str(ic_str *out, ic_str v);
void ic_pt_show_char(ic_str *out, uint32_t c);

#endif
