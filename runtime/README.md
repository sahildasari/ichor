# Runtime

C code that is linked into every Ichor program. It does what generated code should not repeat: memory, text, maps, tasks.

**Where to start reading:** `ic_rt.h`. Each `.h` file explains its part, and the `.c` file next to it does the work.

| Files | What they do |
|---|---|
| `ic_rt` | strings, panics, checked arithmetic, printing |
| `ic_mem.c` | allocating and freeing |
| `ic_map` | the hash map behind `Map` and `Set` |
| `ic_sort.h` | sorting |
| `ic_pow10.h` | a table for printing floats |
| `ic_task`, `ic_conc`, `ic_task_config.h` | tasks, channels, mutexes |
| `ic_net.c` | HTTP requests |
| `ic_tape`, `ic_proptest` | property tests: making inputs and shrinking the ones that fail |
| `ic_record`, `ic_order.h` | recording a run and repeating it |
| `ic_step` | going through a recorded run step by step; linked only for that |

| Folder | What is in it |
|---|---|
| [`js/`](js/README.md) | the same job for programs that run on the website |
| [`tests/`](tests/README.md) | tests of the C code by itself |

After a change here run `node tests/run.mjs --asan`, which looks for memory mistakes.
