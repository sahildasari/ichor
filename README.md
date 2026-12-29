# Ichor

Ichor is a compiled, statically typed language for fast programs that are easy to read, test and
trust. It is memory-safe without a garbage collector or lifetime annotations. A function's signature
says who owns the data, every error it can return and every outside service it can use, and the
compiler checks all three. Programs compile to C11 and then to a native executable.

It is meant to be straightforward to learn: one ownership rule, no lifetimes, no exceptions, no hidden
control flow, and an explanation with an example for every compiler error.

**New here?** [What Ichor is](docs/about.md) ·
[Get started](docs/getting-started.md) ·
[Learn it in twelve lessons](docs/learn.md)

[![Ichor demo video](site/src/poster.png)](https://cdn.hackclub.com/01a2bec5-8062-7906-a4fc-6e499727bdeb/ichor-demo%281%29.mp4)

[Watch the demo](https://cdn.hackclub.com/01a2bec5-8062-7906-a4fc-6e499727bdeb/ichor-demo%281%29.mp4) (4:35, with sound).

## A first look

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

Read the signature of `total` from left to right: it reads a path without keeping it, returns an
`i64`, fails only with `IoError` or `Rejected`, and touches nothing but the file system. The test
gives it a file system in memory, so no file is created.

## Language

- **Ownership.** Parameters read, modify (`inout`) or consume (`own`) their arguments.
  References are second-class: they cannot be stored or returned, so no lifetimes are needed.
- **Error sets.** `-> T ! A | B` lists every error type. `catch` is checked for exhaustiveness.
- **Capabilities.** Files, the network, time and randomness are interfaces named in a `uses` clause and
  supplied by the caller. Tests substitute them with `with`, and `ichor audit` lists everything a
  program can reach.
- **Packages with permissions.** Each package lists what it may reach. An update that reaches for
  more, such as reading files, does not compile until you allow it. See [packages](docs/packages.md).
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
| `ichor run FILE --record REC` | run and record everything the program is given: input, files, time, random seed, and the order in which its tasks ran |
| `ichor replay FILE REC [--trace\|--step]` | repeat that run exactly, crash included, without touching any file. `--trace` lists the calls that led to the end, `--step` goes back from it, shows the variables and finds the step that last changed one, in every task |
| `ichor audit FILE [--allow LIST]` | list the files, network addresses, clock, environment and randomness a program can reach |
| `ichor add ADDRESS` | use a package from a Git repository, after showing what it can reach |
| `ichor fix FILE [--write]` | show, or make, the changes that the errors suggest, such as a misspelled name corrected |
| `ichor explain CODE` | explain an error such as `E0401`, with an example and a fix |
| `ichor emit-c FILE` | print the generated C |

## Benchmarks

<!-- BENCH:BEGIN -->
Time in milliseconds, best of up to 12 runs, lower is better. The last line is the geometric mean.

| Program | Ichor | C | Rust | C++ | Zig | Go | Python | Perl |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| binary_trees | 99 | 175 | 194 | 208 | 224 | 258 | 1,179 | 4,395 |
| fannkuch | 146 | 134 | 151 | 140 | 175 | 162 | 4,900 | 12,468 |
| nbody | 212 | 190 | 186 | 218 | 149 | 253 | 15,155 | 30,272 |
| sieve | 260 | 283 | 253 | 280 | 308 | 281 | 9,172 | 31,109 |
| spectral_norm | 140 | 140 | 153 | 140 | 154 | 152 | 21,794 | 35,319 |
| word_count | 141 | 142 | 245 | 195 | 117 | 175 | 1,748 | 2,602 |
| sorting | 129 | 407 | 159 | 287 | 331 | 511 | 1,208 | 2,046 |
| text | 125 | 87 | 131 | 61 | 75 | 174 | 923 | 645 |
| int_map | 232 | 113 | 219 | 341 | 201 | 312 | 2,403 | 4,546 |
| matmul | 156 | 159 | 143 | 155 | 252 | 228 | 19,865 | 25,940 |
| **mean, Ichor = 1** | **1.00** | **1.06** | **1.14** | **1.17** | **1.16** | **1.49** | **27** | **49** |

Array bounds and integer overflow are checked in every Ichor build. Zig is built with `ReleaseFast`,
which removes its checks; Rust keeps bounds checks and wraps on overflow; C and C++ check neither.

The largest differences come from libraries. Ichor and Rust hash maps with SipHash, which resists
crafted input, while Zig uses a faster hash and the C programs a table written for the task.
binary_trees mostly measures the allocator.

Reading 100 million lines from standard input and grouping them by station, one thread, a line at a
time: Zig 2.6 s, C 3.8 s, Go 4.1 s, Rust 5.7 s, C++ 6.0 s, Ichor 6.9 s, Python 44.9 s, Perl 47.4 s.

Measured on 2026-12-26 on an Intel Core i7-1165G7 under Ubuntu 24.04. The programs are in
[`bench/`](bench/) and [`bench/langs/`](bench/langs/); all versions must print the same result
before they are timed. To run them on your machine: `node bench/langs.mjs`.
<!-- BENCH:END -->

## Status

<!-- STATUS:BEGIN -->
Version 1.1.0. The language is new and has not been used in production.

The test suite has 1695 tests, all passing. Tests that execute programs also pass under
AddressSanitizer and UndefinedBehaviorSanitizer, and the concurrency tests under ThreadSanitizer.

Not supported: generic traits, supertraits, generic type aliases, interface implementations for
generic or built-in types, and methods as function values. There is no package
manager. A channel that contains itself is never freed.
<!-- STATUS:END -->

## Documentation

[What Ichor is](docs/about.md) ·
[Getting started](docs/getting-started.md) ·
[Course](docs/learn.md) with [exercises](exercises/) ·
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
