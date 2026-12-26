# Command line

| Command | What it does |
|---|---|
| `ichor run FILE [-- ARGS]` | compile and run; everything after `--` goes to the program |
| `ichor build FILE [-o OUT] [--release]` | produce an executable |
| `ichor check FILE` | check types, ownership and errors without building |
| `ichor test [FILE\|DIR] [-k TEXT]` | run the `test` and `prop` blocks of a file, or of every `.ic` file below a directory |
| `ichor emit-c FILE [--test]` | print the generated C |
| `ichor parse FILE` | print the syntax tree as JSON |
| `ichor --version`, `ichor help` | |

## Options

| Option | For | Meaning |
|---|---|---|
| `--release` | `build`, `run`, `test` | optimise: `gcc -O3` with link-time optimisation. Slower to build. Checks stay on |
| `-o OUT` | `build` | where to put the executable |
| `-k TEXT` | `test` | only the tests whose name contains `TEXT` |
| `--cases N` | `test` | how many inputs each `prop` tries |
| `--seed N` | `test` | repeat a run of the property tests; a failure prints its seed |

## Exit status

| Status | Meaning |
|---|---|
| `0` | success |
| `1` | compile errors, a failing test, or an error that escaped `main` |
| `2` | wrong use of the `ichor` command |
| `70` | the program panicked |
| `101` | an internal error of the compiler: please report it |
| `128 + n` | the program was killed by signal `n` |
| other | the program called `exit` with it |

## Environment

| Variable | Meaning |
|---|---|
| `ICHOR_CC`, `CC` | the C compiler, tried in this order; the default is `cc`. Only gcc 13 is tested |
| `ICHOR_CACHE_DIR` | where compiled pieces are kept; the default is `.ichor-cache/` in the checkout, or the system's temporary directory if that is not writable |
| `ICHOR_SANITIZE=1` | build with gcc's AddressSanitizer and UndefinedBehaviorSanitizer, for finding bugs in the compiler itself |
| `ICHOR_SANITIZE=thread` | the same with ThreadSanitizer |

The cache can be deleted at any time. The compiler never uses the network.

## Reading an error

```
error[E0401]: use of moved value `name`
  --> path/file.ic:12:9
   |
12 |     println(name)
   |             ^^^^ moved on line 11
```

The code in brackets leads to a page entry with an example and a fix:
[diagnostics](diagnostics.md).
