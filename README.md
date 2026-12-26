# Ichor

Ichor is a statically typed, compiled systems language. It is memory-safe without a garbage
collector or lifetime annotations, and function signatures declare both the errors a function
can return and the external services it can use. The compiler emits C11 and builds native
executables with gcc.

```ichor
struct Rejected { line: i64 }

fn total(path: str) -> i64 ! IoError | Rejected uses Fs {
    var sum = 0
    for (i, line) in Fs.read(path)?.lines().enumerate() {
        sum += i64.parse(line) else raise Rejected { line: i64.sat(i) + 1 }
    }
    sum
}

test "a malformed line is reported by number" {
    var fs = MemFs.new()
    with Fs = &fs {
        Fs.write("in.txt", "4\nx")?
        let bad = total("in.txt") catch {
            Rejected { line } => line,
            IoError { reason, .. } => panic(reason),
        }
        assert bad == 2
    }
}
```

## Language

- **Ownership.** Parameters read, modify (`inout`) or consume (`own`) their arguments.
  References are second-class: they cannot be stored or returned, so no lifetimes are needed.
- **Error sets.** `-> T ! A | B` lists every error type. `catch` is checked for exhaustiveness.
- **Capabilities.** I/O, time and randomness are interfaces named in a `uses` clause and
  supplied by the caller. Tests substitute them with `with`, and `ichor audit` lists everything a
  program can reach.
- **Checked arithmetic.** Integer overflow and out-of-range indexing panic in all builds.
- **Structured concurrency.** `group`, `gather` and `first` join their tasks before returning.
- **Testing.** `test` and `prop` blocks are built in; failing properties are shrunk.

## Usage

Requires Node 26+ and gcc (tested with gcc 13 on x86-64 Linux). The compiler has no runtime
dependencies.

```sh
bin/ichor run examples/hello.ic
```

| Command | Description |
|---|---|
| `ichor run FILE [-- ARGS]` | compile and run |
| `ichor build FILE [-o OUT] [--release]` | build an executable |
| `ichor check FILE` | type and ownership checks |
| `ichor test [FILE\|DIR] [-k TEXT] [--seed N] [--cases N]` | run `test` and `prop` blocks |
| `ichor run FILE --record REC` | run and record everything the program is given: input, files, time, random seed |
| `ichor replay FILE REC` | repeat that run exactly, crash included, without touching any file |
| `ichor audit FILE [--allow LIST]` | list the files, clock, environment and randomness a program can reach |
| `ichor emit-c FILE` | print the generated C |

## Benchmarks

<!-- BENCH:BEGIN -->
Time in milliseconds, best of up to 12 runs, lower is better. The last line is the geometric mean.

| Program | Ichor | C | Rust | C++ | Zig | Go | Python | Perl |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| binary_trees | 108 | 194 | 209 | 223 | 247 | 276 | 1,273 | 4,927 |
| fannkuch | 160 | 150 | 167 | 154 | 194 | 183 | 6,014 | 15,629 |
| nbody | 217 | 204 | 198 | 224 | 153 | 260 | 17,407 | 34,728 |
| sieve | 272 | 288 | 273 | 286 | 323 | 289 | 11,009 | 37,272 |
| spectral_norm | 145 | 145 | 154 | 146 | 156 | 156 | 23,370 | 37,271 |
| word_count | 146 | 153 | 262 | 206 | 122 | 182 | 1,877 | 2,897 |
| sorting | 170 | 423 | 167 | 293 | 334 | 532 | 1,266 | 2,146 |
| text | 134 | 94 | 140 | 65 | 80 | 184 | 966 | 682 |
| int_map | 278 | 116 | 238 | 350 | 207 | 327 | 2,630 | 4,915 |
| matmul | 161 | 162 | 149 | 162 | 264 | 233 | 21,003 | 27,104 |
| **mean, Ichor = 1** | **1.00** | **1.02** | **1.11** | **1.12** | **1.12** | **1.43** | **27** | **50** |

Array bounds and integer overflow are checked in every Ichor build. Zig is built with `ReleaseFast`,
which removes its checks; Rust keeps bounds checks and wraps on overflow; C and C++ check neither.

The largest differences come from libraries. Ichor and Rust hash maps with SipHash, which resists
crafted input, while Zig uses a faster hash and the C programs a table written for the task.
binary_trees mostly measures the allocator.

Reading 100 million lines from standard input and grouping them by station, one thread, a line at a
time: Zig 3.4 s, C 4.3 s, Go 4.6 s, Rust 5.8 s, C++ 6.6 s, Ichor 6.9 s, Python 50.2 s, Perl 52.8 s.

Measured on 2026-12-26 on an Intel Core i7-1165G7 under Ubuntu 24.04. The programs are in
[`bench/`](bench/) and [`bench/langs/`](bench/langs/); all versions must print the same result
before they are timed. To run them on your machine: `node bench/langs.mjs`.
<!-- BENCH:END -->

## Status

<!-- STATUS:BEGIN -->
Version 1.1.0. The language is new and has not been used in production.

The test suite has 1625 tests, all passing. Tests that execute programs also pass under
AddressSanitizer and UndefinedBehaviorSanitizer, and the concurrency tests under ThreadSanitizer.

Not supported: generic traits, supertraits, generic type aliases, interface implementations for
generic or built-in types, and methods as function values. There is no package manager or
language server. A channel that contains itself is never freed.
<!-- STATUS:END -->

## Documentation

[Getting started](docs/getting-started.md) ·
[Tour](docs/tour.md) ·
[Recipes](docs/recipes.md) ·
[Ownership](docs/ownership.md) ·
[Errors](docs/errors.md) ·
[Capabilities](docs/capabilities.md) ·
[Testing](docs/testing.md) ·
[Concurrency](docs/concurrency.md) ·
[Performance](docs/performance.md) ·
[Standard library](docs/stdlib.md) ·
[Command line](docs/cli.md) ·
[Diagnostics](docs/diagnostics.md) ·
[Specification](SPEC.md) ·
[Examples](examples/) ·
[Editor support](editors/)

## Development

```sh
npm install              # TypeScript, for type-checking only
npx tsc --noEmit
node tests/run.mjs       # optional argument filters by path; --asan, --tsan
node tests/docs.mjs      # compiles and runs the code in the documentation
```

The compiler is in `src/`, the C runtime in `runtime/` and the standard library in `std/`.

## Origins

Inspired by [Blood](https://github.com/anomalyco/blood), whose testable services and built-in
property tests prompted the project. Capability passing follows Koka and Effekt, value semantics
Hylo, error sets Zig, and structured concurrency Trio. The implementation shares no code with
any of them.

## License

[MIT](LICENSE)
