/* Build configuration of ic_task.c inside an Ichor program: misuse is an Ichor panic. */
#ifndef IC_TASK_CONFIG_H
#define IC_TASK_CONFIG_H
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L /* before any system header: ic_task.c needs it */
#endif
#include "ic_rt.h"
#define IC_PANIC(msg) ic_panic((msg), "runtime")
/* a stack of its own for the handler that reports a stack overflow (ic_rt.h) */
#define IC_THREAD_ENTER()                                                                          \
  _Alignas(16) unsigned char ic_signal_stack[IC_SIGNAL_STACK];                                     \
  ic_stack_guard ic_guard;                                                                         \
  ic_stack_guard_enter(&ic_guard, ic_signal_stack, sizeof ic_signal_stack)
#define IC_THREAD_LEAVE() ic_stack_guard_leave(&ic_guard)
#endif
