# Capabilities

In Ichor a function cannot reach the outside world just because it wants to. Printing, files,
the clock, the environment, randomness, the network, and any service you define yourself are
**capabilities**: a function must declare the ones it uses, and some caller must have
installed an implementation. This page follows [`SPEC.md`](../SPEC.md) §9.

## Why

Two things follow from making authority explicit:

- **Signatures are honest.** `fn total(xs: List<i64>) -> i64` cannot write a file or read
  the clock. `fn sync(dir: str) ! IoError uses Fs, Clock` can, and says so. You learn what a
  function may touch without reading its body or the bodies of what it calls.
- **Tests replace the world without special machinery.** The construct that gives a program
  the real file system is the same one a test uses to give it a file system in memory. No
  mocking framework, no global to patch, and no way for a test to touch the disk by accident,
  because a test body starts with nothing but a captured console.

## Interfaces, `uses` and `with`

An `interface` describes a service. Calls to it are written `Interface.method(args)`.

```ichor
interface Prices {
    fn price_of(item: str) -> i64 ! Unknown
}

struct Unknown { item: str } deriving Show

fn basket_total(items: List<str>) -> i64 ! Unknown uses Prices {
    var sum = 0
    for it in items { sum += Prices.price_of(it)? }
    sum
}

struct FixedPrices { table: Map<str, i64> }

impl Prices for FixedPrices {
    fn price_of(self, item: str) -> i64 ! Unknown {
        self.table.get(item) else raise Unknown { item: item.clone() }
    }
}

fn main() {
    var table: Map<str, i64> = Map.new()
    table["pear"] = 40
    table["plum"] = 25
    let prices = FixedPrices { table }
    let total = with Prices = prices {
        basket_total(["pear", "plum", "pear"]) else 0
    }
    println(total)          // 105
}
```

The pieces:

- **`interface`** lists methods without a receiver. Interfaces may not be generic in v1.
- **`impl Interface for Type`** provides them. Each method adds a receiver: `self` if the
  handler only reads its own state, `inout self` if it changes it.
- **`uses A, B`** goes after the return type and the error set: `fn f() -> T ! E uses A, B`.
- **`with I = expr { body }`** evaluates `expr`, whose type must implement `I` (`E0511`),
  keeps it alive for the block, and makes it the handler for `I` inside `body`. The `with`
  expression has the value of `body`.

**The check (`E0510`).** Calling `I.method`, or calling any function that `uses I`, is
allowed only if the current function declares `uses I` or the call is lexically inside a
`with I = ...`. So the requirement travels up the call chain until it reaches either a `with`
or `main`.

## A handler with state: the test double

A handler that records what happened needs `inout self`, and is installed by borrowing a
mutable variable with `&`. Inside the block the variable is inaccessible (`E0411`), because
the handler has exclusive use of it. Afterwards it is yours again, and the test can inspect
it.

```ichor
interface Prices {
    fn price_of(item: str) -> i64 ! Unknown
}

struct Unknown { item: str } deriving Show

fn basket_total(items: List<str>) -> i64 ! Unknown uses Prices {
    var sum = 0
    for it in items { sum += Prices.price_of(it)? }
    sum
}

struct FlatPrices { each: i64, asked: List<str> }

impl Prices for FlatPrices {
    fn price_of(inout self, item: str) -> i64 ! Unknown {
        self.asked.push(item.clone())
        if item == "unicorn" { raise Unknown { item: item.clone() } }
        self.each
    }
}

test "the total asks for every item once" {
    var prices = FlatPrices { each: 10, asked: List.new() }
    with Prices = &prices {
        assert basket_total(["pear", "plum"])? == 20
    }
    assert prices.asked == ["pear", "plum"]
}

test "an unknown item stops the total" {
    var prices = FlatPrices { each: 10, asked: List.new() }
    let total = with Prices = &prices {
        basket_total(["pear", "unicorn", "plum"]) else -1
    }
    assert total == -1
    assert prices.asked.len() == 2
}
```

Several handlers can be installed at once: `with A = a, B = &b { ... }`.

## Scoping is lexical

A handler is found by looking outwards through the source text, not through the call stack at
run time.

- A closure uses the handlers that were in scope where the closure was **written**.
- Inside a closure literal passed to a non-escaping parameter, capabilities are charged to
  the enclosing function. `xs.each(x => println(x))` works in any function that
  `uses Console`.
- An escaping closure — one that is stored, returned, or passed to an `own` parameter — may
  not use capabilities at all (`E0512`). A handler must not outlive its `with` block, and an
  escaping closure could carry it out.
- Task bodies in `group`, `gather` and `first` may use capabilities, because those blocks are
  scoped too. Calls into one handler from several tasks are serialised.

### Wrapping a handler

An impl method may itself declare `uses`. It sees the handlers in scope at the `with` that
installed it, so a handler can wrap the outer handler of the same interface:

```ichor
interface Prices {
    fn price_of(item: str) -> i64 ! Unknown
}

struct Unknown { item: str } deriving Show

struct FlatPrices { each: i64 }

impl Prices for FlatPrices {
    fn price_of(self, item: str) -> i64 ! Unknown { self.each }
}

struct Discount { percent: i64 }

impl Prices for Discount {
    fn price_of(self, item: str) -> i64 ! Unknown uses Prices {
        let full = Prices.price_of(item)?            // the outer Prices
        full * (100 - self.percent) / 100
    }
}

test "a discount wraps the prices outside it" {
    let flat = FlatPrices { each: 200 }
    let sale = Discount { percent: 25 }
    with Prices = flat {
        assert Prices.price_of("pear")? == 200
        with Prices = sale {
            assert Prices.price_of("pear")? == 150
        }
    }
}
```

## Host capabilities

The runtime provides six interfaces. They are in the prelude.

| Interface | Methods |
|---|---|
| `Console` | `print(s: str)`, `println(s: str)`, `eprintln(s: str)`, `read_line() -> str?` |
| `Fs` | `read(path: str) -> str ! IoError`, `write(path: str, data: str) ! IoError`, `append(path, data) ! IoError`, `exists(path) -> bool`, `is_dir(path) -> bool`, `is_link(path) -> bool`, `remove(path) ! IoError`, `list(path) -> List<str> ! IoError` |
| `Clock` | `now_ms() -> u64`, `sleep(ms: u64)` |
| `Env` | `args() -> List<str>`, `get(name: str) -> str?` |
| `Random` | `next_u64() -> u64` |
| `Net` | `get(url: str) -> Response ! NetError`, `send(url: str, request: Request) -> Response ! NetError` |

- **`main` implicitly `uses` every host interface**, with the real implementations.
- **`test` and `prop` bodies implicitly use only `Console`**, which the test runner captures
  and shows for failing tests. Everything else must be installed with `with`.
- The prelude functions `print`, `println` and `eprintln` are shorthands for the `Console`
  methods, so they need `uses Console` outside `main` and tests. The shorthands accept any
  `Show` value; the `Console` methods themselves take a `str`.
- `exit(code: i32) -> Never` needs `uses Env`.
- `dbg(x)` prints `[file:line] x = <show>` to standard error and needs no capability. It is
  meant for debugging only.

```ichor
fn roll(sides: u64) -> u64 uses Random {
    Random.next_u64() % sides + 1
}

fn play() uses Console, Random {
    let a = roll(6)
    let b = roll(6)
    println("you rolled {a} and {b}")
    if a == b { println("doubles!") }
}

fn main() {
    play()
}
```

### Test doubles in the standard library

There is one test double for each host interface. They are in the prelude, so they need no
import:

| Interface | Made with | Behaviour and extra methods |
|---|---|---|
| `Console` | `BufferConsole.new()`, `BufferConsole.with_input(lines)` | `output()` is what `print` and `println` wrote, `errors()` what `eprintln` wrote; `push_input(line)` queues a line for `read_line`, which gives `None` when none are left |
| `Fs` | `MemFs.new()` | files in memory; reading a missing file is an `IoError` with the reason `no such file`; a directory exists when a file is below it |
| `Clock` | `FakeClock.new()`, `FakeClock.at(ms)` | starts at 0 or at `ms`; `sleep` advances virtual time at once, and so does `advance(ms)` |
| `Env` | `FakeEnv.new()` | no arguments and no variables until `set_args(args)` and `set(name, value)` |
| `Random` | `SeededRandom.new(seed)` | the same seed gives the same sequence |
| `Net` | `FakeNet.new()` | answers prepared with `answer(url, status, body)`; `fail(url, reason)` prepares a failure; `sent()` is what was asked |

```ichor
fn log_line(path: str, text: str) ! IoError uses Fs, Clock {
    Fs.append(path, "{Clock.now_ms()} {text}\n")?
}

test "entries are appended in order" {
    var fs = MemFs.new()
    var clock = FakeClock.new()
    with Fs = &fs, Clock = &clock {
        Fs.write("ship.log", "")?
        log_line("ship.log", "cast off")?
        Clock.sleep(90_000)                  // no real waiting: virtual time jumps
        log_line("ship.log", "open water")?
        let text = Fs.read("ship.log")?
        assert text.contains("cast off")
        assert text.ends_with("open water\n")
    }
}

test "the same seed rolls the same dice" {
    var a = SeededRandom.new(11)
    var b = SeededRandom.new(11)
    let x = with Random = &a { Random.next_u64() }
    let y = with Random = &b { Random.next_u64() }
    assert x == y
}
```

When you need to assert on something the library double does not record,
write your own as in [A handler with state](#a-handler-with-state-the-test-double): a
handler is an ordinary struct with an `impl`.

## Going online

`Net` sends one HTTP request and gives back the response. A function that does so says `uses Net`:

```ichor
import std.url

fn weather(city: str) -> str ! NetError uses Net {
    let response = Net.get("https://weather.test/now?city={url.encode(city)}")?
    if response.ok() { response.body.clone() } else { "unknown ({response.status})" }
}

fn report(text: str) -> i64 ! NetError uses Net {
    let request = Request.post(text)
        .with_header("Content-Type", "text/plain")
        .with_timeout(5_000)
    Net.send("https://weather.test/report", request)?.status
}

test "asks for the city" {
    var net = FakeNet.new()
    net.answer("https://weather.test/now?city=S%C3%A3o%20Paulo", 200, "sunny")
    with Net = &net { assert weather("São Paulo")? == "sunny" }
}

test "sends the text" {
    var net = FakeNet.new()
    net.answer("https://weather.test/report", 201, "")
    with Net = &net { assert report("hail")? == 201 }
    let (_, request) = net.sent()[0].clone()
    assert request.body == "hail" && request.timeout_ms == 5000
}
```

- A 404 or a 500 is a response like any other: look at `status` or `ok()`. `NetError` means that no
  usable response came: no connection, a bad certificate, no answer in time.
- Every request has a time limit, 30 seconds unless you set one.
- Redirects are not followed. The response has the status 301 or similar and a `location` header.
- `https://` addresses have their certificate checked, always. There is no switch to turn it off, and no
  second try without encryption.
- Put text into an address with `url.encode`, or a `&` in it becomes part of the address.
- The body has to be UTF-8 text of at most 64 MiB. Images and archives do not work yet.
- Requests need the system library `libcurl`. Most Linux systems have it. A program that makes no
  requests does not need it.

[`examples/newest.ic`](../examples/newest.ic) calls a real web API and tests what happens when it is busy.
The exact rules are in [`SPEC.md`](../SPEC.md) §9.

## See what a program can reach

Because every access is declared, the compiler can list them all: `ichor audit main.ic` names each
file, network, clock, environment and randomness access that `main` can get to, and `--allow` turns that
into a check. See [auditing a program](cli.md#auditing-a-program).

The same goes for each [package](packages.md) you use: it has its own list of what it may reach.

## Errors you will meet

| Code | Meaning |
|---|---|
| `E0510` | a capability is used without `uses` or an enclosing `with` |
| `E0511` | the `with` handler does not implement the interface |
| `E0512` | an escaping closure uses a capability |
| `E0411` | the variable borrowed by `with I = &place` is used inside the block |

Examples and fixes are in [diagnostics.md](diagnostics.md).
