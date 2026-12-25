/* Build configuration of ic_task.c inside an Ichor program: misuse is an Ichor panic. */
#ifndef IC_TASK_CONFIG_H
#define IC_TASK_CONFIG_H
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L /* before any system header: ic_task.c needs it */
#endif
#include "ic_rt.h"
#define IC_PANIC(msg) ic_panic((msg), "runtime")
#endif
