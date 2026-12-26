# Ichor

A compiled, memory-safe systems language without a garbage collector or lifetime annotations,
where a function's signature says what can go wrong and what it may touch.

**Inspired by Blood.** Ichor was inspired by the
[Blood language](https://github.com/anomalyco/blood). See [Origins](#origins).

[![Ichor demo video](media/out/ichor-demo-preview.webp)](media/out/ichor-demo.mp4)

Source files end in `.ic`. The compiler translates them to C11 and uses the system C compiler
to build a native executable. The language is defined in [SPEC.md](SPEC.md);
[Status](#status) says how much of it the compiler accepts.

## Features

- **Ownership without lifetimes.** A parameter reads, modifies (`inout`) or takes (`own`) its
  argument. References are never stored in fields or returned, so none can dangle.
- **Error sets.** `-> T ! A | B` lists the ways a function can fail. Callers must deal with
  them.
- **Capabilities.** A function that reaches outside says so with `uses`. The caller decides
  what it reaches, and a test can substitute its own implementation with `with`.
- **Checked arithmetic.** Integer overflow panics. Lossy conversions are written out.
- **Tests in the language.** `test` blocks, and `prop` blocks for property tests with
  shrinking.
- **Structured concurrency.** A task cannot outlive the block that started it.

## Get started

You need Node 26 or newer and gcc (tested with gcc 13). There is nothing to install: the
compiler has no runtime dependencies and runs from a checkout.

Save this as `hello.ic`:

```ichor
fn main() {
    println("Hello from Ichor")
}
```

Then, from the root of the checkout:

```sh
bin/ichor run hello.ic
```

To call it as `ichor` from anywhere, add the checkout's `bin/` directory to your `PATH`.

## Examples

### Ownership

```ichor
struct Account { owner: str, cents: i64 }

fn describe(a: Account) -> str { "{a.owner} holds {a.cents} cents" }   // read
fn deposit(inout a: Account, cents: i64) { a.cents += cents }          // modify
fn close(own a: Account) -> i64 { a.cents }                            // take

fn main() {
    var acct = Account { owner: "mira", cents: 500 }
    deposit(&acct, 250)              // `&` marks an argument that may be modified
    println(describe(acct))          // nothing is copied, `acct` stays usable
    let paid = close(acct)           // `acct` is moved into `close`
    println("paid out {paid}")
    // println(describe(acct))       // error[E0401]: use of moved value `acct`
}
```

### Error sets

```ichor
enum ConfigError { Missing(str), NotANumber(str) }
struct OutOfRange { value: i64 }

fn lookup(cfg: Map<str, str>, key: str) -> i64 ! ConfigError {
    let text = cfg.get(key) else raise Missing(key.clone())
    i64.parse(text) else raise NotANumber(text.clone())
}

fn port(cfg: Map<str, str>) -> i64 ! ConfigError | OutOfRange {
    let p = lookup(cfg, "port")?
    if p < 1 || p > 65535 { raise OutOfRange { value: p } }
    p
}

fn main() {
    var cfg: Map<str, str> = Map.new()
    cfg["port"] = "80a"
    let p = port(cfg) catch {
        Missing(_) => 8080,
        NotANumber(_) => 8080,
        e: OutOfRange => e.value.clamp(1, 65535),
    }
    println("listening on {p}")
}
```

`?` passes a failure up, `else` supplies a fallback, and `catch` must cover the whole set.

### Capabilities

```ichor
interface Mailer {
    fn deliver(to: str) ! Bounced
}

struct Bounced { to: str }

fn welcome(users: List<str>) -> u64 uses Mailer {
    var sent: u64 = 0
    for u in users {
        Mailer.deliver(u) else { continue }
        sent += 1
    }
    sent
}

struct Outbox { sent: List<str>, blocked: str }

impl Mailer for Outbox {
    fn deliver(inout self, to: str) ! Bounced {
        if to == self.blocked { raise Bounced { to: to.clone() } }
        self.sent.push(to.clone())
    }
}

test "welcome skips an address that bounces" {
    var outbox = Outbox { sent: List.new(), blocked: "ghost@example.test" }
    with Mailer = &outbox {
        assert welcome(["ann@example.test", "ghost@example.test"]) == 1
    }
    assert outbox.sent == ["ann@example.test"]
}
```

Run it with `bin/ichor test`. The console, files, clock, environment and randomness are
reached the same way.

### Property tests

```ichor
fn dedup(xs: List<i64>) -> List<i64> {
    var out: List<i64> = List.new()
    for x in xs {
        if !out.contains(x) { out.push(x) }
    }
    out
}

prop "dedup keeps every distinct value" (xs: List<i64>) {
    let kept = dedup(xs)
    for x in xs { assert kept.contains(x) }
}
```

`ichor test` generates the arguments. When a property fails, it shrinks the input and prints
the seed that replays it.

### Concurrency

```ichor
fn sum(lo: u64, hi: u64) -> u64 {
    var n: u64 = 0
    for k in lo..hi { n += k }
    n
}

fn main() {
    let (low, high) = gather { sum(0, 500), sum(500, 1000) }
    println("{low + high}")
}
```

`gather` runs both calls as tasks and continues when both have finished.

### Larger programs

[`examples/`](examples/) holds longer programs, with their expected output in
`examples/expected/`.

| Program | Subject |
|---|---|
| [hello.ic](examples/hello.ic) | first program |
| [word_freq.ic](examples/word_freq.ic) | maps, strings, a file system capability |
| [ledger.ic](examples/ledger.ic) | parameter modes and ownership |
| [json.ic](examples/json.ic) | a parser with error sets |
| [config.ic](examples/config.ic) | layered configuration with two capabilities |
| [rate_limiter.ic](examples/rate_limiter.ic) | a clock that tests control |
| [inventory.ic](examples/inventory.ic) | traits and generics |
| [priority_queue.ic](examples/priority_queue.ic) | a generic heap with property tests |
| [stack_vm.ic](examples/stack_vm.ic) | an assembler and interpreter |
| [adventure.ic](examples/adventure.ic) | enums and pattern matching |
| [parallel_wc.ic](examples/parallel_wc.ic) | tasks and channels |
| [matrix/](examples/matrix/) | a program split into modules |

## Status

<!-- STATUS:BEGIN -->
The current version is 1.0.1. The language is new and has not been used in production.
There is no package manager or language server.

What works, and is covered by the test suite (1594 tests, all passing):

- the core language: structs, enums, patterns, generics, modules, `List`, `Map`, `Set` and `str`;
- move and borrow checking, and destruction of values on every way out of a scope;
- traits, closures, function values and iterators;
- error sets and capabilities, with a test double for each host service;
- `test` and `prop` blocks, with shrinking;
- tasks (`group`, `spawn`, `gather`, `first`), channels, mutexes and atomics.

The tests that execute programs also pass under AddressSanitizer and
UndefinedBehaviorSanitizer (`node tests/run.mjs --asan`), and the concurrency tests pass under
ThreadSanitizer (`--tsan`).

What the compiler does not accept yet: generic traits, supertraits, generic type aliases,
interfaces implemented for generic or built-in types, and `for x in &xs` over anything but a
list. Methods cannot be passed as function values; wrap them in a closure. All of these are
compile errors, most of them `E0999`.

The programs in [`examples/`](examples/) print their expected output, and their own tests pass.
<!-- STATUS:END -->

## Benchmarks

<!-- BENCH:BEGIN -->
Six small programs, each written once in Ichor and once in C, in [`bench/`](bench/). Both
versions of a program must print the same result before they are timed.

| Program | C (ms) | Ichor (ms) | Ichor / C |
|---|---:|---:|---:|
| binary_trees | 178.1 | 182.1 | 1.02 |
| fannkuch | 132.5 | 136.4 | 1.03 |
| nbody | 196.8 | 210.1 | 1.07 |
| sieve | 288.8 | 286.3 | 0.99 |
| spectral_norm | 143.8 | 142.6 | 0.99 |
| word_count | 166.7 | 197.2 | 1.18 |

Lower is better. Five of the six are within 7 percent of C, and word_count takes 18 percent
longer. A difference of a percent or two, in either direction, is within the noise: read sieve
and spectral_norm as level with C, not as faster.

Array bounds and integer overflow are checked in every build, release included. Where gcc can
prove a check redundant it removes it. That is why spectral_norm does so well: its size is a
constant in the source. A variant that reads the size at run time took about 1.26 times as long
as C.

word_count is mostly hash map work, and the two versions do not use the same map. Ichor's
built-in `Map` hashes with SipHash and a random key, which protects against crafted input, and
keeps insertion order. The C program has a hand-written table with FNV-1a, a cheaper hash
without that protection.

Measured on 2026-12-25 with version 1.0.1 on an Intel Core i7-1165G7 with gcc 13.3.0. Times are
wall clock, start-up included, best of twelve runs. Both sides were compiled with `-O3`; the
Ichor build also uses link-time optimisation. To run them on your machine:

```sh
node bench/run.mjs --runs 12
```
<!-- BENCH:END -->

## Tools

| Command | What it does |
|---|---|
| `ichor run FILE [-- ARGS]` | compile and run a program |
| `ichor build FILE [-o OUT] [--release]` | produce an executable |
| `ichor check FILE` | type and ownership checks only |
| `ichor test [FILE\|DIR] [-k TEXT] [--seed N] [--cases N]` | run `test` and `prop` items |
| `ichor emit-c FILE` | print the generated C |

Compile errors carry a code. [docs/diagnostics.md](docs/diagnostics.md) lists each with an
example and a fix. Syntax highlighting for VS Code and Vim is in [`editors/`](editors/).

To work on the compiler:

```sh
npm install                 # TypeScript, used only for type-checking
npx tsc --noEmit
node tests/run.mjs          # an optional argument filters by path
```

## Documentation

- [Tour](docs/tour.md)
- [Ownership](docs/ownership.md), including its trade-offs
- [Errors](docs/errors.md)
- [Capabilities](docs/capabilities.md)
- [Testing](docs/testing.md)
- [Concurrency](docs/concurrency.md)
- [Standard library](docs/stdlib.md)
- [Diagnostics](docs/diagnostics.md)
- [Specification](SPEC.md), which wins where it and the other pages disagree

## Repository

| Path | Contents |
|---|---|
| [`bin/`](bin/) | the `ichor` launcher |
| [`src/`](src/) | the compiler, in TypeScript |
| [`runtime/`](runtime/) | the C runtime linked into every program |
| [`std/`](std/) | the standard library, in Ichor |
| [`tests/`](tests/) | the test suite |
| [`examples/`](examples/) | example programs |
| [`bench/`](bench/) | benchmark programs |
| [`docs/`](docs/) | documentation |
| [`editors/`](editors/) | editor support |
| [`media/`](media/) | the demo video and the scripts that render it |

## Origins

Ichor began as a response to the Blood language
([github.com/anomalyco/blood](https://github.com/anomalyco/blood)). Blood's testable services
and built-in property tests were the spark. The goal of Ichor is to offer those same strengths
on a memory model that is sound by construction.

Ichor also draws on:

- Koka and Effekt, for capability passing
- Hylo, for mutable value semantics
- Zig, for error sets and test blocks
- Trio, for structured concurrency

Ichor is original work. It shares no code, text or examples with Blood or with the other
languages named here.

## License

MIT. See [LICENSE](LICENSE).
