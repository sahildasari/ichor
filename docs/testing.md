# Testing

Tests are part of the language: `test` blocks for examples, `prop` blocks for properties
checked against generated inputs. This page follows [`SPEC.md`](../SPEC.md) §11.

## Test blocks

```ichor
fn shipping(weight_g: i64) -> i64 {
    if weight_g <= 500 { 300 } else { 300 + (weight_g - 500) / 100 * 40 }
}

fn main() {
    println(shipping(1200))
}

test "light parcels pay the base rate" {
    assert shipping(0) == 300
    assert shipping(500) == 300
}

test "heavy parcels pay per 100 g" {
    assert shipping(700) == 380
    assert shipping(1200) == 580, "seven steps above the base"
}
```

- `test "name" { body }` sits at the top level of a module, next to the code it tests.
- Tests are compiled only by `ichor test`. `ichor run` and `ichor build` leave them out.
- `assert cond` or `assert cond, "message"`.

Run them:

```sh
ichor test shop.ic            # the tests of one file
ichor test src/               # every .ic file under a directory
ichor test                    # the current directory
ichor test shop.ic -k heavy   # only tests whose name contains "heavy"
```

## What the runner prints

One line per test, `ok   <name>` or `FAIL <name>`, with indented detail lines under a
failure, then a final summary line of exactly the form `tests: N passed, M failed`. The exit
status is 0 if nothing failed and 1 otherwise.

When the asserted condition is a comparison `a OP b` whose operands implement `Show`, the
failure shows both values. This is the output of the file above with the last assertion
changed to expect `600`, plus a third test that indexes an empty list:

```
ok   light parcels pay the base rate
FAIL heavy parcels pay per 100 g
    assertion failed: shipping(1200) == 600
      message: seven steps above the base
      left:  580
      right: 600
      at shop.ic:16
FAIL an empty list has no last element
    panic: index out of range: the index is 0 but the length is 0
      at shop.ic:22
    output:
      about to index
tests: 1 passed, 2 failed
```

The `ok`/`FAIL` lines and the summary line are fixed by the specification. The layout of the
detail lines is not, and may change.

## Rules inside a test

- **A failed `assert` fails that test**, and the runner continues with the next one. Outside
  tests a failed `assert` is a panic.
- **A panic fails that test** too; the runner survives it.
- **`?` is allowed for any error type.** An error that reaches the end of the test fails it.
  This keeps fallible setup short.
- **A test body has only the `Console` capability**, captured by the runner and shown for
  failing tests (the `output:` lines above). Every other capability — files, clock,
  environment, randomness, the network, your own interfaces — must be installed with `with`. See
  [capabilities.md](capabilities.md).

```ichor
fn parse_pair(text: str) -> (i64, i64) ! ParseError {
    let parts = text.split(",")
    if parts.len() != 2 { raise ParseError { text: text.clone() } }
    (i64.parse(parts[0].trim())?, i64.parse(parts[1].trim())?)
}

test "a pair parses" {
    let (a, b) = parse_pair("3, 14")?          // an error here fails the test
    assert a == 3
    assert b == 14
}

test "a lone number is rejected" {
    let ok = parse_pair("3") catch { _ => (-1, -1) }
    assert ok == (-1, -1)
}
```

## Property tests

A `prop` states something that should hold for *all* inputs, and the runner looks for an
input that breaks it.

```ichor
fn rotate(xs: List<i64>, by: u64) -> List<i64> {
    if xs.is_empty() { return List.new() }
    let k = by % xs.len()
    var out = xs.slice(k, xs.len())
    out.extend(xs.slice(0, k))
    out
}

prop "rotating keeps the length" (xs: List<i64>, by: u64) {
    assert rotate(xs, by).len() == xs.len()
}

prop "rotating by the length changes nothing" (xs: List<i64>) {
    assert rotate(xs, xs.len()) == xs
}

prop "rotating in two steps is rotating by the sum" (xs: List<i64>, a: u64 in 0..=50, b: u64 in 0..=50) {
    assert rotate(rotate(xs, a), b) == rotate(xs, a + b)
}
```

### Generated inputs

Each parameter is generated from its type through the `Arbitrary` trait. It is built in for
all numeric types, `bool`, `char`, `str`, tuples, `List`, `Map`, `Set`, `Option`, `Result`
and `Box`, and it can be derived for your own structs and enums:

```ichor
enum Suit { Clubs, Diamonds, Hearts, Spades } deriving Eq, Show, Copy, Arbitrary

struct Card { suit: Suit, rank: u8 } deriving Eq, Show, Copy, Arbitrary

fn is_red(c: Card) -> bool {
    match c.suit {
        Diamonds => true,
        Hearts => true,
        _ => false,
    }
}

prop "a card is red or black, never both" (c: Card) {
    let black = c.suit == Clubs || c.suit == Spades
    assert is_red(c) != black
}
```

A parameter whose type has no `Arbitrary` is `E0701`. Derive `Show` as well: the runner
prints the counterexample through it.

### Narrowing the inputs

- `name: T in a..b` or `a..=b` restricts an integer parameter to a range.
- `assume(cond)` inside the body discards the current case when `cond` is false.

```ichor
prop "integer division rounds towards zero" (n: i64 in 0..=10_000, d: i64 in 1..=100) {
    let q = n / d
    assert q * d <= n
    assert (q + 1) * d > n
}

prop "abs is never negative, away from the minimum" (n: i64) {
    assume(n != i64.MIN)        // i64.MIN.abs() overflows, which is a panic
    assert n.abs() >= 0
}
```

Prefer a range to `assume` when either would do: a discarded case is a wasted case.

### Cases, seeds and shrinking

- The runner tries **100 cases** per property by default; `--cases N` changes that.
- The seed is derived from the property's name, so a run is repeatable. `--seed N` chooses
  another.
- When a case fails, the runner **shrinks** it: it looks for a smaller input that still
  fails. Shorter collections, numbers nearer zero and earlier enum variants are smaller. The
  result is a counterexample that no single simplification improves, which is usually, but
  not always, the smallest one.
- A panic, a failed `assert` and an escaping error all count as failures.
- A property whose `assume` rejects nearly everything (more than 10 discards per requested
  case) gives up and fails.

```sh
ichor test rotate.ic --cases 1000
ichor test rotate.ic --seed 42 -k "two steps"
```

A property finds what you did not think to write down. This one is false, and a short list is
enough to show it:

```ichor
prop "sorting is the same as reversing" (xs: List<i64>) {
    var sorted = xs.clone()
    sorted.sort()
    var reversed = xs.clone()
    reversed.reverse()
    assert sorted == reversed
}
```

```
FAIL sorting is the same as reversing
    property failed after 4 passing cases (shrunk in 57 steps)
      xs = [-1, 0]
    assertion failed: sorted == reversed
      left:  [-1, 0]
      right: [0, -1]
      at sort.ic:6
    seed: 3084227776986714975 (replay with `--seed 3084227776986714975`)
```

After the `FAIL` line: how many cases passed first, the shrunk arguments (their `Show` text,
with strings and characters quoted), the failure, and the seed. If `--cases` was given, the
replay line includes it: replaying needs both. Console output of the minimal case, if any,
follows under `output:`.

### Properties with capabilities and errors

A `prop` body follows the same rules as a `test` body: `?` is allowed, a panic or an error
fails the case, and only `Console` is available until you install more.

```ichor
prop "what is written can be read back" (body: str) {
    var fs = MemFs.new()
    with Fs = &fs {
        Fs.write("note.txt", body)?
        assert Fs.read("note.txt")? == body
    }
}
```

## Habits that work well

- Keep the logic in functions that take values and return values; they need no capability
  and are the easiest to put under a `prop`.
- Put the effects behind an interface, and give tests a handler that is an ordinary struct
  you can inspect afterwards.
- When a property fails, turn the shrunk counterexample into a `test` so it stays fixed.
