# Recipes

Short, complete programs for everyday jobs. Each one compiles as shown.

## Read a file line by line

Reading files needs the `Fs` capability, so the function says `uses Fs`.

```ichor
fn longest_line(path: str) -> str ! IoError uses Fs {
    var best = ""
    for line in Fs.read(path)?.lines() {
        if line.len() > best.len() { best = line.clone() }
    }
    best
}

test "finds the longest line" {
    var fs = MemFs.new()
    with Fs = &fs {
        Fs.write("poem.txt", "one\nthree\ntwo")?
        assert longest_line("poem.txt")? == "three"
    }
}
```

`Fs.read` loads the whole file. For input larger than memory, read standard input instead.

## Process standard input

`Console.read_line` returns `None` at the end of the input.

```ichor
fn main() {
    var lines = 0
    var bytes: u64 = 0
    while let Some(line) = Console.read_line() {
        lines += 1
        bytes += line.len()
    }
    println("{lines} lines, {bytes} bytes")    // 0 lines, 0 bytes
}
```

## Use the command line arguments

```ichor
fn main() {
    let args = Env.args()
    if args.is_empty() {
        eprintln("usage: greet NAME...")
        exit(2)
    }
    for name in args { println("Hello, {name}") }
}
```

```sh
ichor run greet.ic -- Ada Grace
```

`exit` ends the process at once. Prefer returning from `main` when values still have to be
cleaned up.

## Count things

`update` inserts the default when the key is missing, then changes the value in place.

```ichor
fn main() {
    var counts: Map<str, u64> = Map.new()
    for word in "to be or not to be".split(" ") {
        counts.update(word, 0, n => { n += 1 })
    }
    println(counts)    // {to: 2, be: 2, or: 1, not: 1}
}
```

## Sort by more than one key

```ichor
struct Player { name: str, score: i64 }

fn main() {
    var players = [
        Player { name: "Mo", score: 7 },
        Player { name: "Ann", score: 9 },
        Player { name: "Bo", score: 7 },
    ]
    // best score first, then by name
    players.sort_by((a, b) => match b.score.cmp(a.score) {
        Equal => a.name.cmp(b.name),
        other => other,
    })
    for p in players { print("{p.name} ") }
    println("")    // Ann Bo Mo
}
```

`sort_by` is stable, so sorting by the second key and then by the first gives the same order.

## Handle several kinds of failure

`catch` has to cover every error in the set. Remove an arm and the program does not compile.

```ichor
struct Empty
struct TooLong { limit: u64 }

fn check_name(name: str) -> str ! Empty | TooLong {
    let clean = name.trim()
    if clean.is_empty() { raise Empty }
    if clean.len() > 8 { raise TooLong { limit: 8 } }
    clean
}

fn describe(name: str) -> str {
    check_name(name) catch {
        Empty => "a name is needed",
        TooLong { limit } => "at most {limit} letters",
    }
}

fn main() {
    println(describe("  Iris "))           // Iris
    println(describe(""))                  // a name is needed
    println(describe("Bartholomew"))       // at most 8 letters
}
```

## Make time and chance testable

A function that uses the clock or random numbers says so, and a test supplies its own.

```ichor
fn roll() -> u64 uses Random { Random.next_u64() % 6 + 1 }

fn wait_and_time(ms: u64) -> u64 uses Clock {
    let start = Clock.now_ms()
    Clock.sleep(ms)
    Clock.now_ms() - start
}

test "a die shows one to six" {
    var random = SeededRandom.new(1)
    with Random = &random {
        for _ in 0..100 {
            let n = roll()
            assert n >= 1 && n <= 6
        }
    }
}

test "an hour passes at once" {
    var clock = FakeClock.new()
    with Clock = &clock { assert wait_and_time(3_600_000) == 3_600_000 }
}
```

## Reproduce a crash

This program draws a winner, and now and then it crashes:

```ichor
fn pick(names: List<str>) -> str uses Random {
    let i = Random.next_u64() % (names.len() + 1)
    names[i].clone()
}

fn main() {
    var names: List<str> = []
    while let Some(line) = Console.read_line() { names.push(line) }
    println("The winner is {pick(names)}")
}
```

Record it until it does. The recording holds the input and the random seed, so the crash can be
repeated as often as needed:

```
$ printf 'Ana\nBo\n' | ichor run draw.ic --record crash.rec
panic: index out of range: the index is 2 but the length is 2
  at draw.ic:3
```

Add `dbg(i)` before the line that fails and replay. It is the same draw:

```
$ ichor replay draw.ic crash.rec
replay: the program has changed since this recording was made
[draw.ic:3] i = 2
panic: index out of range: the index is 2 but the length is 2
  at draw.ic:4
```

The remainder should be taken by `names.len()`. With that corrected, the recording that crashed
shows that it works:

```
$ ichor replay draw.ic crash.rec
replay: the program has changed since this recording was made
[draw.ic:3] i = 0
The winner is Ana
```

See [recording and replaying a run](cli.md#recording-and-replaying-a-run) for what is recorded.

## See what led to a crash

This program divides by zero on line 13:

```ichor
struct Item { name: str, price: i64, pack: i64 }

fn parse(line: str) -> Item {
    let parts = line.split(" ")
    let price = i64.parse(parts[1]) catch { _ => 0 }
    let pack = i64.parse(parts[2]) catch { _ => 0 }
    Item { name: parts[0].clone(), price, pack }
}

fn cheapest(items: List<Item>) -> i64 {
    var best = 1000000
    for item in items {
        let each = item.price / item.pack
        if each < best { best = each }
    }
    best
}

fn main() {
    var items: List<Item> = []
    while let Some(line) = Console.read_line() {
        items.push(parse(line))
    }
    println("cheapest: {cheapest(items)}")
}
```

```
$ printf 'tea 300 20\nrice 450 1O\nsalt 90 3\n' | ichor run shop.ic --record shop.rec
panic: division by zero
  at shop.ic:13
```

Nothing is wrong with line 13. Some item has a pack size of 0, and the question is which one. Replay with `--trace`:

```
$ ichor replay shop.ic shop.rec --trace
panic: division by zero
  at shop.ic:13
trace:
     1  main
     2    Console.read_line -> "tea 300 20"
     4    parse (shop.ic:22)
     8    Console.read_line -> "rice 450 1O"
    10    parse (shop.ic:22)
    15    Console.read_line -> "salt 90 3"
    17    parse (shop.ic:22)
    21    Console.read_line -> None
    23    cheapest (shop.ic:24)
    29  panic: division by zero, at shop.ic:13
```

The second line of input ends in the letter `O`, not in a zero. `parse` also took one step more for it than for the other two (10 to 14, not 4 to 7):
the `_ => 0` on line 6, which turned the mistake into a 0.

To see the values, replay with `--step`. `last` goes back to the step that last changed a value, here the item with the size 0:

```
$ ichor replay shop.ic shop.rec --step
panic: division by zero
  at shop.ic:13
step 29, cheapest, called from main at shop.ic:24
  13 |         let each = item.price / item.pack
  item = Item { name: "rice", price: 450, pack: 0 }
  best = 15
  items = [Item { name: "tea", price: 300, pack: 20 }, Item { name: "rice", .. }, ..] (3)
> up
step 29, main
  24 |     println("cheapest: {cheapest(items)}")
  items = [Item { name: "tea", price: 300, pack: 20 }, Item { name: "rice", .. }, ..] (3)
> last items[1]
`items[1]` got its value in this step:
step 9, main
  22 |         items.push(parse(line))
  line = "rice 450 1O"
  items = [Item { name: "tea", price: 300, pack: 20 }]
> next in
step 10, parse, called from main at shop.ic:22
   4 |     let parts = line.split(" ")
  line = "rice 450 1O"
> next
step 11, parse, called from main at shop.ic:22
   5 |     let price = i64.parse(parts[1]) catch { _ => 0 }
  parts = ["rice", "450", "1O"]
  line = "rice 450 1O"
> next
step 12, parse, called from main at shop.ic:22
   6 |     let pack = i64.parse(parts[2]) catch { _ => 0 }
  price = 450
  parts = ["rice", "450", "1O"]
  line = "rice 450 1O"
> show parts[2]
"1O"
> quit
```

The session starts at the crash, and `rice` has the pack size 0 there. `items` is a parameter, so its value comes from the caller: `up`.
There `items[1]` got its value when line 22 called `parse`. `next in` goes into that call, and two statements later the text to convert is `1O`.

See [what happened before the end](cli.md#what-happened-before-the-end) for how to read the list, and
[go back from the end](cli.md#go-back-from-the-end) for all commands.

## Split work between threads

`gather` runs each expression in its own thread and waits for all of them.

```ichor
fn sum(xs: List<i64>, from: u64, to: u64) -> i64 {
    var total = 0
    for i in from..to { total += xs[i] }
    total
}

fn main() {
    let xs = (1..=1000).collect()
    let half = xs.len() / 2
    let (a, b) = gather { sum(xs, 0, half), sum(xs, half, xs.len()) }
    println(a + b)    // 500500
}
```

Both threads read `xs` without a copy. That is allowed because neither can outlive the block.

## Check a rule on many inputs

A `prop` is run on random inputs. When it fails, the runner looks for a smaller input that
fails too, and prints a seed to repeat the run.

```ichor
fn dedup(own xs: List<i64>) -> List<i64> {
    var seen: Set<i64> = Set.new()
    xs.filter(x => seen.insert(x))
}

prop "dedup keeps exactly the distinct values" (xs: List<i64>) {
    let out = dedup(xs.clone())
    assert out.all(x => xs.contains(x))
    assert xs.all(x => out.contains(x))
    assert out.all(x => out.count(y => y == x) == 1)
}
```

## Read a JSON config file

Describe the file as a struct and let `deriving Json` do the rest. The error names the place that
is wrong: a line and column when the text is not JSON, otherwise the member, as in ``port: 70000 does
not fit `u16` ``.

```ichor
import std.json

struct Config {
    name: str,
    port: u16,
    hosts: List<str>,
    log_file: str?,     // may be missing
} deriving Json, Show

fn main() {
    let text = Fs.read("config.json") else {
        eprintln("cannot read config.json")
        return
    }
    let config = json.decode<Config>(text) catch {
        e: json.DecodeError => {
            eprintln("config.json: {e}")
            return
        }
    }
    println("name: {config.name}, port: {config.port}")
}
```

`json.encode(config)` gives the text back. For JSON whose shape you do not know, use
`Json.parse`: [std.json](stdlib.md#stdjson).

`main` uses `Fs` without saying so: `main` implicitly has every host capability. In a
function that is not `main`, the signature would need `uses Fs`.
