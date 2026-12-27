/*
 * ic_record.h -- recording a run and playing it back (SPEC.md section 13, `ichor replay`).
 *
 * A program without tasks is a function of what the host gives it: lines of input, file
 * contents, arguments, environment variables, the clock and the random seed. In a program
 * built for recording, each of those answers can be written to a file, in order, and a later
 * run can be given the same answers without asking the host.
 *
 * ic_record.c defines the host functions of ic_rt.h (`ic_fs_read` and so on). They call the
 * ones declared here, which do the work, and record or replay around them.
 */
#ifndef IC_RECORD_H
#define IC_RECORD_H

#include "ic_rt.h"

/* Called first in a program built for recording. ICHOR_RECORD=FILE starts a recording,
 * ICHOR_REPLAY=FILE plays one back; with neither the program runs as usual. `program`
 * identifies the source, so that a replay can say when it has changed. */
void ic_record_init(const char *program);

/* Leaves a recording complete; safe to call from a signal handler, and more than once. */
void ic_record_finish(void);

/* Is a recording being played back? */
bool ic_replaying(void);

/* The generator's state after seeding: written to the recording, or replaced from it. */
void ic_record_seed(uint64_t state[4]);

/* the host itself: ic_rt.c */
bool ic_host_read_line(ic_str *out);
ic_list ic_host_env_args(void);
bool ic_host_env_get(ic_str name, ic_str *out);
bool ic_host_fs_exists(ic_str path);
bool ic_host_fs_is_dir(ic_str path);
bool ic_host_fs_is_link(ic_str path);
uint64_t ic_host_clock_now_ms(void);
bool ic_host_fs_read(ic_str path, ic_str *out, ic_str *reason);
bool ic_host_fs_write(ic_str path, ic_str data, bool append, ic_str *reason);
bool ic_host_fs_remove(ic_str path, ic_str *reason);
bool ic_host_fs_list(ic_str path, ic_list *out, ic_str *reason);
/* ic_net.c */
bool ic_host_net_send(ic_str url, ic_str method, ic_list headers, ic_str body, uint64_t timeout_ms, int64_t *status,
                      ic_list *out, ic_str *reason);

#endif /* IC_RECORD_H */
