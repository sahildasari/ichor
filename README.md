# Ichor

Ichor is a statically typed, compiled, memory-safe systems language with no garbage collector
and no lifetime annotations. Source files end in `.ic`. The compiler translates Ichor to C11
and uses the system C compiler to produce a native executable.

The language is defined by [`SPEC.md`](SPEC.md). This README and the pages under
[`docs/`](docs/) describe the language **as specified**. The compiler is still being built, so
not everything described here runs yet: the [Status](#status) section says what does.

The design rests on six ideas:

1. **Sound by construction.** References exist only as parameter passing modes and as
   lexically scoped bindings. They are never stored in a field, a collection, an escaping
   closure or a return value, so there is nothing that can dangle.
2. **Capabilities, not ambient authority.** A function that touches the outside world says
   so with `uses`. Tests swap in their own implementation with `with`.
3. **Errors are values with sets.** `-> T ! A | B` lists exactly what can go wrong.
4. **No silent data loss.** Integer overflow panics; lossy conversions must be named.
5. **Testing is part of the language.** `test` blocks and `prop` property tests with shrinking.
6. **Structured concurrency.** A task never outlives the block that started it.

## Status

<!-- STATUS:BEGIN -->
**Status: v0.0.3.** What the test suite (`node tests/run.mjs`, 1363 passing tests) verifies today:

- the core language, generics, patterns, modules, collections and the prelude;
- ownership (§6): move and borrow checking, and destruction on every way out of a scope.
  The run, panic and `ichor test` tests also pass under AddressSanitizer and
  UndefinedBehaviorSanitizer (`node tests/run.mjs --asan`), with leak detection on for the
  programs that end normally;
- traits, closures, function values and iterators (§7, §10);
- error sets with `raise`, `?`, `else`, `catch`, `try` (§8), and capabilities with
  `interface`, `uses` and `with` handlers, including the std test doubles (§9);
- structured concurrency (`group`, `spawn`, `gather`, `first`, `Channel`, `Mutex`, `Atomic`,
  §11), whose run, panic and `ichor test` tests also pass under ThreadSanitizer
  (`node tests/run.mjs --tsan concurrency`).

Specified but not implemented yet (the compiler answers `E0999`, or rejects the program
with another error; it never accepts and miscompiles them): property tests (`prop`),
function types that carry an error set (`fn(T) -> U ! E`) or a `uses` clause, `?`/`raise`
inside a closure, fallible functions and methods as function values, generic traits and
supertraits, generic interface impls.
<!-- STATUS:END -->

## A 60-second tour

### Values, loops, string interpolation

```ichor
fn main() {
    let planets = ["Mercury", "Venus", "Earth"]
    var letters: u64 = 0
    for p in planets {
        println("{p} has {p.len()} letters")
        letters += p.len()
    }
    println("{letters} letters in all")
}
```

`let` binds immutably, `var` mutably. Local types are inferred; function signatures are
written out. `{expr}` inside a string inserts the value's `Show` text.

### Ownership: three parameter modes

```ichor
struct Account { owner: str, cents: i64 } deriving Show

fn describe(a: Account) -> str { "{a.owner} holds {a.cents} cents" }   // read
fn deposit(inout a: Account, cents: i64) { a.cents += cents }          // exclusive
fn close(own a: Account) -> i64 { a.cents }                            // take

fn main() {
    var acct = Account { owner: "mira", cents: 500 }
    deposit(&acct, 250)              // `&` marks the argument that may be modified
    println(describe(acct))          // read: nothing is copied, `acct` stays usable
    let paid_out = close(acct)       // `acct` is moved into `close` and destroyed there
    println("paid out {paid_out}")
    // println(describe(acct))       // error[E0401]: use of moved value `acct`
}
```

A plain parameter reads, `inout` gets exclusive access, `own` takes the value. A function
never returns a borrow and a struct never holds one. See [docs/ownership.md](docs/ownership.md)
for what that buys and what it costs.

### Error sets

```ichor
enum ConfigError { Missing(str), NotANumber(str) } deriving Show
struct OutOfRange { value: i64 } deriving Show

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

The types after `!` are the whole list of failures. `?` passes a failure up, `else` supplies
a fallback, `catch` handles each case and must cover the set. Ignoring a fallible result is a
compile error.

### Capabilities, and a test double

```ichor
interface Mailer {
    fn deliver(to: str, body: str) ! Bounced
}

struct Bounced { to: str } deriving Show

fn welcome(users: List<str>) -> u64 uses Mailer {
    var sent: u64 = 0
    for u in users {
        Mailer.deliver(u, "welcome aboard, {u}") else { continue }
        sent += 1
    }
    sent
}

struct Outbox { sent: List<str>, blocked: str }

impl Mailer for Outbox {
    fn deliver(inout self, to: str, body: str) ! Bounced {
        if to == self.blocked { raise Bounced { to: to.clone() } }
        self.sent.push(to.clone())
    }
}

test "welcome skips an address that bounces" {
    var outbox = Outbox { sent: List.new(), blocked: "ghost@example.test" }
    with Mailer = &outbox {
        assert welcome(["ann@example.test", "ghost@example.test", "raj@example.test"]) == 2
    }
    assert outbox.sent == ["ann@example.test", "raj@example.test"]
}
```

`welcome` cannot send mail unless its signature says `uses Mailer`, and it cannot run unless
some caller installed a `Mailer` with `with`. The test installs an in-memory one and then
inspects it. The same mechanism covers the console, the file system, the clock, the
environment and randomness.

### Property tests

```ichor
fn dedup(xs: List<i64>) -> List<i64> {
    var out: List<i64> = List.new()
    for x in xs {
        if !out.contains(x) { out.push(x) }
    }
    out
}

prop "dedup twice is the same as dedup once" (xs: List<i64>) {
    let once = dedup(xs)
    assert dedup(once) == once
}

prop "dedup keeps every distinct value" (xs: List<i64>) {
    let kept = dedup(xs)
    for x in xs { assert kept.contains(x) }
}
```

`ichor test` generates the arguments, and when a property fails it shrinks the input to a
smaller counterexample and prints the seed that replays it.

### Structured concurrency

```ichor
fn is_prime(k: u64) -> bool {
    if k < 2 { return false }
    var d: u64 = 2
    while d * d <= k {
        if k % d == 0 { return false }
        d += 1
    }
    true
}

fn count_primes(lo: u64, hi: u64) -> u64 {
    var n: u64 = 0
    for k in lo..hi {
        if is_prime(k) { n += 1 }
    }
    n
}

fn collect(found: Mutex<List<u64>>, lo: u64, hi: u64) {
    for k in lo..hi {
        if is_prime(k) { found.lock(xs => xs.push(k)) }
    }
}

fn main() {
    // Two tasks; the tuple is ready when both are done.
    let (low, high) = gather { count_primes(0, 5_000), count_primes(5_000, 10_000) }
    println("{low + high} primes below 10000")

    // Any number of tasks; the block ends when every one of them has finished.
    let found: Mutex<List<u64>> = Mutex.new(List.new())
    group {
        spawn collect(found, 0, 20)
        spawn collect(found, 20, 40)
    }
    var primes = found.lock(xs => xs.clone())
    primes.sort()
    println("{primes}")
}
```

Tasks are started only inside `group`, `gather` and `first`, and those blocks do not finish
until their tasks have. Tasks borrow the surrounding variables read-only and share mutable
state through `Channel`, `Mutex` and `Atomic`.

## Install and use

Ichor is used from a git checkout. There is no installer and no package to download.

Requirements:

- **Node 26 or newer.** The compiler is TypeScript that Node runs directly; it has no runtime
  dependencies, so no `npm install` is needed to use it.
- **gcc or clang** on the `PATH`, to compile the generated C.

From the root of the checkout:

```sh
bin/ichor run hello.ic
```

`bin/ichor` is a small shell launcher. To call it as `ichor` from anywhere, put a symbolic
link to it in a directory on your `PATH`, or add the checkout's `bin/` directory to `PATH`.

### Commands

| Command | What it does |
|---|---|
| `ichor run FILE [-- ARGS]` | compile and run a program; arguments after `--` go to the program |
| `ichor build FILE [-o OUT] [--release]` | produce an executable (`--release` optimises; the default is a fast debug build) |
| `ichor check FILE` | type and ownership check only, no executable |
| `ichor test [FILE\|DIR] [-k TEXT] [--seed N] [--cases N]` | run `test` and `prop` items; `-k` filters by name |
| `ichor emit-c FILE` | print the generated C |

Exit status: `0` on success; `1` for compile errors, failing tests, or an error escaping
`main`; `70` for a panic.

Compile errors carry a code, listed with an example and a fix for each in
[docs/diagnostics.md](docs/diagnostics.md):

```
error[E0401]: use of moved value `name`
  --> path/file.ic:12:9
   |
12 |     println(name)
   |             ^^^^ moved on line 11
```

### Working on the compiler

```sh
npm install                 # development dependency: TypeScript, for type-checking only
npx tsc --noEmit            # type-check the compiler
node tests/run.mjs          # run the test suite (an optional argument filters by path)
```

## Documentation

- [docs/tour.md](docs/tour.md) — a guided tour of the whole language
- [docs/ownership.md](docs/ownership.md) — the ownership model, why it is the way it is, and its trade-offs
- [docs/errors.md](docs/errors.md) — error sets, `raise`, `?`, `else`, `catch`, `try`, panics
- [docs/capabilities.md](docs/capabilities.md) — interfaces, `uses`, `with`, host capabilities
- [docs/testing.md](docs/testing.md) — `test`, `assert`, `prop`, shrinking, the test runner
- [docs/concurrency.md](docs/concurrency.md) — `group`, `gather`, `first`, channels, cancellation
- [docs/stdlib.md](docs/stdlib.md) — standard library reference
- [docs/diagnostics.md](docs/diagnostics.md) — every error code
- [SPEC.md](SPEC.md) — the specification; where it and these pages disagree, the specification wins

## Origins

Ichor began as a response to the Blood language
([github.com/anomalyco/blood](https://github.com/anomalyco/blood)). Blood's testable services
and built-in property tests were the spark. The goal of Ichor is to offer those same strengths
on a memory model that is sound by construction.

Ichor also draws on:

- **Koka** and **Effekt** — capability passing
- **Hylo** — mutable value semantics
- **Zig** — error sets and test blocks
- **Trio** — structured concurrency

Ichor is original work: it shares no code, text or examples with Blood or with the other
languages named here. No benchmarks have been run, and this project makes no performance
claims and no claims of comparison with any other language.

## License

MIT. See [LICENSE](LICENSE).
