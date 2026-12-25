# Errors

Ichor separates two kinds of failure, following [`SPEC.md`](../SPEC.md) §8:

- **Errors** are expected outcomes — a file is missing, the input is malformed. They are
  ordinary values, a function's signature lists them, and the caller must deal with them.
- **Panics** are bugs — an index out of range, an overflow. They stop the program.

## Error sets

A function that can fail lists its error types after `!`:

```ichor
enum TicketError { SoldOut, TooYoung(i64) } deriving Show
struct BadSeat { row: i64 } deriving Show

fn check_age(age: i64) ! TicketError {
    if age < 12 { raise TooYoung(age) }
}

fn seat_price(row: i64) -> i64 ! BadSeat {
    if row < 1 || row > 30 { raise BadSeat { row } }
    if row <= 5 { 90 } else { 40 }
}

fn book(age: i64, row: i64, left: i64) -> i64 ! TicketError | BadSeat {
    if left == 0 { raise SoldOut }
    check_age(age)?
    seat_price(row)?
}

fn main() {
    let price = book(30, 2, 10) else 0
    println(price)                                  // 90

    let refused = book(9, 2, 10) catch {
        SoldOut => 0,
        TooYoung(age) => {
            println("too young at {age}")           // too young at 9
            0
        },
        e: BadSeat => {
            println("there is no row {e.row}")
            0
        },
    }
    println(refused)                                // 0
}
```

- `T ! E1 | E2` is a *fallible result*. The set is a set of nominal types — any struct or
  enum can be an error — and its order and duplicates do not matter.
- `fn f() ! E` returns `()` or fails.
- A fallible result appears only as a function return type or inside a `fn` type. It is not a
  value you can put in a variable (see [`try`](#try--a-first-class-result) for that).

There is no error supertype and no implicit conversion between error types. If `book` can
fail in three ways, its signature shows three ways, and a caller that handles them with
`catch` is told by the compiler when a fourth is added.

## Raising

`raise e` leaves the function with the error `e`. The type of `e` must be in the function's
error set (`E0501`). `raise` has type `Never`, so it can stand wherever a value is expected:

```ichor
enum StatsError { NoData } deriving Show

fn average(xs: List<f64>) -> f64 ! StatsError {
    let n = if xs.is_empty() { raise NoData } else { f64(xs.len()) }
    xs.sum() / n
}

fn main() {
    println(average([2.0, 3.0]) else 0.0)      // 2.5
}
```

## Handling

A fallible call must be handled where it is made. Leaving it unhandled, or binding it to a
variable as it is, is `E0502`. There are four ways to handle one.

### `?` — pass it on

`e?` yields the value if `e` succeeded, and otherwise returns its error from the enclosing
function. Every error type `e` can produce must be in the enclosing function's set (`E0501`).

### `else` — a fallback

`e else fallback` is the value of `e`, or `fallback` if it failed. The fallback is evaluated
only when needed, and it may leave instead of producing a value:

```ichor
fn total(lines: List<str>) -> i64 {
    var sum = 0
    for line in lines {
        let n = i64.parse(line) else { continue }     // skip what is not a number
        sum += n
    }
    sum
}

fn main() {
    println(total(["4", "four", "40"]))               // 44
    let depth = i64.parse("deep") else -1
    println(depth)
}
```

### `catch` — handle each case

`e catch { arms }` matches on the error value. An arm is one of:

- a pattern of one of the error types: `TooYoung(age)`, `BadSeat { row }`;
- a typed binding `name: Type`, which catches every value of that type;
- `_`, which catches everything left.

The arms must cover the whole error set (`E0320`). An arm that produces a value must produce
one of the call's own type: the `catch` stands where the successful value would have been. An
arm may also `raise` (to translate the error into one of the enclosing function's) or
`return`. To turn success and failure into some other type, use `try` and `match` on the
`Result`.

```ichor
struct Timeout { after_ms: u64 } deriving Show
struct Refused { host: str } deriving Show
struct Unreachable { host: str } deriving Show

fn dial(host: str, attempt: u64) -> u64 ! Timeout | Refused {
    if host == "" { raise Refused { host: host.clone() } }
    if attempt < 2 { raise Timeout { after_ms: 500 } }
    attempt
}

fn connect(host: str) -> u64 ! Unreachable {
    var attempt: u64 = 0
    loop {
        let done = dial(host, attempt) catch {
            _slow: Timeout => 0,                                // 0 means "try again"
            Refused { host: h } => raise Unreachable { host: h },
        }
        if done > 0 { return done }
        attempt += 1
    }
}

fn main() {
    println(connect("harbour") else 0)                  // 2
    let failed = connect("") catch { e: Unreachable => 0 }
    println(failed)                                     // 0
}
```

### `try` — a first-class `Result`

`try e` turns a fallible `T ! E` into a `Result<T, E>` value, which can be stored, returned,
put in a list and matched later. The error set must have exactly one type (`E0503`); for a
larger set, use `catch` to fold it into one type first.

```ichor
fn main() {
    let inputs = ["12", "x", "30"]
    var results: List<Result<i64, ParseError>> = List.new()
    for s in inputs { results.push(try i64.parse(s)) }

    for r in results {
        match r {
            Ok(n) => println("number {n}"),
            Err(e) => println("not a number: {e.text}"),
        }
    }
}
```

`?` also works on a `Result<T, E>` (it passes on the `Err`), and on an `Option<T>` inside a
function that returns an `Option` (it passes on `None`). `else` works on `Option` too:
`map.get(k) else 0`.

```ichor
fn initials(first_name: str, last_name: str) -> str? {
    let a = first_name.chars().first()?
    let b = last_name.chars().first()?
    Some("{a}{b}")
}

fn main() {
    println(initials("Mae", "Okoro") else "--")     // MO
    println(initials("", "Okoro") else "--")        // --
}
```

## Where the layout matters

`else` and `catch` are postfix forms with the lowest precedence of all operators, so they
apply to the whole expression on their left. A line that starts with `catch` or `else`
continues the previous line:

```ichor
fn main() {
    let n = i64.parse("17")
        else 0
    println(n + 1)
}
```

`let PATTERN = e else { ... }` with a pattern that can fail (`let Some(x) = ...`) is the
pattern form described in the [tour](tour.md#patterns). With a plain name, `_`, or a tuple of
those, the `else` is the error fallback described here.

## Errors and `main`

`fn main() ! E` is allowed. An error that escapes `main` prints `error: ` followed by its
`Show` text to standard error and exits with status 1, so error types that can reach `main`
must implement `Show`.

```ichor
struct Usage { hint: str } deriving Show

fn main() ! Usage {
    let args = Env.args()
    if args.is_empty() { raise Usage { hint: "give a file name" } }
    println("processing {args[0]}")
}
```

`Env.args()` does not include the program's own name. With `ichor run FILE -- ARGS` it is what
follows the `--`.

## Errors in tests and closures

In `test` and `prop` bodies `?` is allowed for any error type; an error fails the test.

A closure infers its error set from its body. A `fn` type may declare errors,
`fn(str) -> i64 ! ParseError`, and a generic error parameter lets failures flow through a
higher-order function: `fn map<U, E>(self, f: fn(T) -> U ! E) -> List<U> ! E`. When the
closure cannot fail, `E` is `Never`, and `T ! Never` is just `T`.

```ichor
fn parse_all(texts: List<str>) -> List<i64> ! ParseError {
    texts.map(t => i64.parse(t)?)?
}

fn main() {
    println(parse_all(["1", "2"]) else List.new())      // [1, 2]
    println(parse_all(["1", "two"]) else List.new())    // []
}
```

Inside a closure literal, `?` and `raise` refer to the closure's own error set, and `return`
returns from the closure.

## Panics

A panic is for a bug, not for an error:

- integer overflow, division by zero, a shift by too many bits;
- an index out of range, a missing key read with `m[k]`, `unwrap()` on `None`;
- `panic("message")`, `unreachable()`, a failed `assert` outside a test.

A panic prints `panic: <message>` and the source location (`file:line`) to standard error and
exits with status **70**. A panic cannot be caught, and `defer`red expressions do not run.
Inside `ichor test`, a panic fails the test that caused it and the runner goes on to the
next.

```ichor
fn main() {
    let readings = [3, 5]
    println(readings[2])        // panics: index out of range; exit status 70
}
```

The rule of thumb: if a caller could reasonably be expected to recover, it is an error and
belongs in the signature. If it means the program is wrong, it is a panic.

## Standard error types

The prelude defines three ([stdlib.md](stdlib.md#prelude)):

- `ParseError { text: str }` — from `T.parse` and `str.from_utf8`;
- `IoError { path: str, reason: str }` — from the `Fs` capability;
- `Closed` — from channel operations.
