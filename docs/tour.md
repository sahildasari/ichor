# A tour of Ichor

This page walks through the whole language in the order you would meet it when writing a
program. It follows [`SPEC.md`](../SPEC.md); where a topic has its own page, the tour gives the
short version and links to the long one.

Every sample here is compiled and run by the test suite. If you would rather learn step by step, with
exercises, take the [course](learn.md). The README's
[Status](../README.md#status) section lists the parts of the language that version rejects.

Contents: [Hello](#hello) · [Bindings and types](#bindings-and-types) ·
[Numbers](#numbers) · [Text](#text) · [Functions](#functions) ·
[Control flow](#control-flow) · [Structs and enums](#structs-and-enums) ·
[Patterns](#patterns) · [Collections](#collections) · [Ownership](#ownership) ·
[Traits and generics](#traits-and-generics) · [Closures](#closures) · [Errors](#errors) ·
[Capabilities](#capabilities) · [Tests](#tests) · [Concurrency](#concurrency) ·
[Modules](#modules) · [The command line](#the-command-line)

## Hello

```ichor
fn main() {
    println("hello, world")
}
```

Save it as `hello.ic` and run it with `ichor run hello.ic`. A program has exactly one
`fn main()` in its entry file.

Comments are `// to the end of the line`, `/// doc comments`, and `/* block comments */`,
which nest.

## Bindings and types

```ichor
const MAX_LIVES: i64 = 3

fn main() {
    let name = "Juno"            // immutable; the type `str` is inferred
    var lives = MAX_LIVES        // mutable
    lives -= 1
    let ratio: f64 = 0.5         // an annotation, when you want one
    let name = name.to_upper()   // shadowing makes a new binding
    println("{name} has {lives} lives, ratio {ratio}")
}
```

- `let` binds immutably and `var` mutably. Assigning to a `let` binding is error `E0302`.
- Local types are inferred. Function signatures are always written out.
- There are no null values, no implicit conversions and no mutable globals. `const` values are
  compile-time constants.
- **The case rule is enforced** (`E0105`): types, traits, interfaces, enum variants, generic
  parameters and constants start with an uppercase letter; functions, variables, parameters,
  fields and modules start with a lowercase letter or `_`.

The built-in types:

| Type | Meaning |
|---|---|
| `i8 i16 i32 i64 u8 u16 u32 u64` | fixed-width integers |
| `f32 f64` | IEEE floats |
| `bool`, `char` | a `char` is one Unicode scalar value |
| `str` | owned, growable UTF-8 text |
| `()` | unit |
| `(A, B)` | tuple, with fields `.0`, `.1` |
| `List<T>` | growable array; literal `[a, b, c]` |
| `Map<K, V>`, `Set<T>` | hash map and set that iterate in insertion order |
| `Option<T>`, also written `T?` | `Some(x)` or `None` |
| `Result<T, E>` | `Ok(x)` or `Err(e)` |
| `Box<T>` | one heap-allocated `T`, for recursive types |
| `fn(A, B) -> R` | a function or closure |

A statement ends at a newline or a `;`. A line continues when it obviously must: inside
`( )` and `[ ]`, after a binary operator, a `,`, a `.` or an `=`, and before a line that
starts with `.`, `else` or `catch`. So a long expression is broken **after** the operator:

```ichor
fn main() {
    let total = 1_000 +
        2_000 +
        3_000
    let shout = "quiet"
        .to_upper()
        .repeat(2)
    println("{total} {shout}")
}
```

## Numbers

An integer literal takes its type from where it is used and is `i64` when nothing constrains
it; a float literal is `f64` unless the context says `f32`. Literals may be written `1_000`,
`0xff`, `0b1010`, `0o17`, `2.5e-3`.

Both operands of an arithmetic or comparison operator must have the same type. Nothing
converts by itself.

```ichor
fn main() {
    let small: u8 = 200
    let wide = u32(small)          // T(x): only when no value can be lost
    let half = f64(wide) / 2.0
    println("{wide} {half}")       // 200 100.0

    let big: i64 = 300
    println(u8.wrap(big))          // 44: two's-complement truncation
    println(u8.sat(big))           // 255: clamped to the range of u8
    println(u8.try(big))           // None: 300 is not a u8
    println(u8.try(big - 100))     // Some(200)
    println(i64.MAX)
}
```

| Form | Use |
|---|---|
| `T(x)` | lossless conversions only: widening integers, any integer to `f64`, `f32` to `f64`, `char` to `u32`, `u8` to `char`. Anything else is `E0310` |
| `T.wrap(x)` | integer to integer, truncating |
| `T.sat(x)` | integer or float to integer, clamping (NaN becomes 0) |
| `T.try(x)` | integer or float to `T?`; `None` if not exactly representable |
| `char.try(x)` | integer to `char?`; `None` if no character has that number |
| `f32.from(x)`, `f64.from(x)` | the nearest float for any number |
| `T.parse(s)` | text to number; fails with `ParseError` |
| `x.show()` | number to text |

**Overflow is never silent.** `+`, `-`, `*` and unary `-` on integers panic on overflow in
every build mode, `/` and `%` panic on division by zero, and shifts panic when the count is
at least the bit width. When wrapping is what you mean, say so with `+%`, `-%`, `*%`:

```ichor
fn main() {
    let top: u8 = 255
    println(top +% 1)     // 0
    println(top + 1)      // panics: exit status 70
}
```

Operators from loosest to tightest: `else`/`catch` (postfix, see [Errors](#errors)), `||`,
`&&`, comparisons, ranges `..` `..=`, `|`, `^`, `&`, shifts, `+ -`, `* / %`, unary `- ! ~`,
then postfix `?`, `.name`, calls and indexing. Comparisons do not chain. Assignment and the
compound forms (`+=` and friends) are statements, not expressions.

## Text

`str` is owned, growable UTF-8. Lengths and indices are in bytes; `chars()` gives the
characters.

```ichor
fn main() {
    let word = "naïve"
    println("{word.len()} bytes, {word.chars().len()} chars")   // 6 bytes, 5 chars

    var line = "tea"
    line.push(",milk")
    line.push_char('!')
    let parts = line.split(",")
    println("{parts}")                    // [tea, milk!]
    println(parts.join(" + "))            // tea + milk!
    println("sum: {1 + 2}, braces: \{ \}")
    println(r"raw: \n and {this} stay as written")
}
```

`{expr}` inside a string literal inserts the `Show` text of `expr`; write `\{` for a literal
brace. Raw strings `r"..."` have no escapes and no interpolation. `+` concatenates two
strings into a new one. The full method list is in [stdlib.md](stdlib.md#str).

## Functions

```ichor
fn square(n: i64) -> i64 { n * n }

fn greet(name: str) uses Console {
    println("good morning, {name}")
}

fn sign(n: i64) -> i64 {
    if n < 0 { return -1 }
    if n == 0 { return 0 }
    1
}

fn main() {
    greet("Noor")
    println("{square(7)} {sign(-12)}")
}
```

The body is a block, and the value of the block is the return value; `return e` leaves early.
A function with no `->` returns `()`.

Two things can follow the return type: an error set (`! ParseError`, see [Errors](#errors))
and a capability list (`uses Console`, see [Capabilities](#capabilities)). `greet` needs
`uses Console` because it prints; `main` is given every host capability implicitly.

## Control flow

Everything block-like is an expression: `if`/`else`, `match`, a `loop` that breaks with a
value, and a plain `{ ... }` block all produce the value of their last expression.

```ichor
fn collatz_steps(start: u64) -> u64 {
    var n = start
    var steps: u64 = 0
    while n != 1 {
        n = if n % 2 == 0 { n / 2 } else { 3 * n + 1 }
        steps += 1
    }
    steps
}

fn main() {
    let limit: u64 = 6
    for i in 1..=limit {                       // 1..limit would stop before limit
        println("{i}: {collatz_steps(i)} steps")
    }

    var k: u64 = 1
    let slow = loop {
        if collatz_steps(k) > 100 { break k }  // `break value` is the value of the loop
        k += 1
    }
    println("{slow} needs more than 100 steps")

    for c in "abc".chars() { print("{c} ") }
    println("")
    for (i, name) in ["ant", "bee"].enumerate() { println("{i} {name}") }
}
```

`for` runs over ranges, lists, maps (as `(key, value)` pairs, in insertion order), sets,
`s.chars()`, `xs.enumerate()`, channels, and any `Iterator`. `break` and `continue` apply to
the innermost loop.

One syntax rule to remember: a struct literal cannot stand bare in the header of `if`,
`while`, `for` or `match`, because its `{` would be read as the start of the body. Put it in
parentheses.

## Structs and enums

```ichor
struct Point { x: f64, y: f64 } deriving Eq, Show, Copy

enum Command {
    Go(i64),
    Turn { degrees: i64 },
    Say(str),
    Stop,
} deriving Show

impl Point {
    fn origin() -> Point { Point { x: 0.0, y: 0.0 } }        // static: Point.origin()
    fn norm(self) -> f64 { (self.x * self.x + self.y * self.y).sqrt() }
    fn shift(inout self, dx: f64) { self.x += dx }
}

fn main() {
    var p = Point.origin()
    p.shift(3.0)
    let x = 1.5
    let y = 4.0
    let q = Point { x, y }                 // shorthand for Point { x: x, y: y }
    let r = Point { y: 0.0, ..q }          // the other fields come from q
    println("{p} {q.norm()} {r == q}")

    let plan = [Go(2), Turn { degrees: 90 }, Say("hi"), Stop]
    println("{plan}")
}
```

- `deriving` follows the closing `}` and asks the compiler to write `Eq`, `Ord`, `Hash`,
  `Show`, `Copy`, `Default` or `Arbitrary` for the type. With `import std.json` it can also write
  [`Json`](stdlib.md#your-own-types-deriving-json), which turns the type into JSON and back.
- Enum variants are constructors in the module's scope: write `Go(2)` and `Stop`. The
  qualified form `Command.Stop` always works and is required when two enums in scope share a
  variant name (`E0204`).
- Methods live in `impl` blocks. The receiver is `self` (read), `inout self` (may modify) or
  `own self` (consumes). A function without `self` is static.
- A type that contains itself needs indirection — `Box`, `List`, `Map` or `Option<Box<..>>` —
  or it is `E0330`:

```ichor
enum Expr {
    Num(i64),
    Add(Box<Expr>, Box<Expr>),
    Neg(Box<Expr>),
}

fn eval(e: Expr) -> i64 {
    match e {
        Num(n) => n,
        Add(a, b) => eval(*a) + eval(*b),
        Neg(inner) => -eval(*inner),
    }
}

fn main() {
    let e = Add(Box.new(Num(40)), Box.new(Neg(Box.new(Num(-2)))))
    println(eval(e))        // 42
}
```

`type Grid = List<List<i64>>` gives an existing type another name.

## Patterns

Patterns appear in `match`, `if let`, `while let`, `let`, `let ... else`, `for` and closure
parameters.

```ichor
enum Command {
    Go(i64),
    Turn { degrees: i64 },
    Say(str),
    Stop,
}

fn describe(c: Command) -> str {
    match c {
        Go(0) => "stay put",
        Go(n) if n < 0 => "back {-n}",
        Go(1..=3) => "a few steps forward",
        Go(n) => "forward {n}",
        Turn { degrees: 90 } => "turn right",
        Turn { degrees } => "turn {degrees} degrees",
        Say(text) => "say {text}",
        Stop => "stop",
    }
}

fn first_word(line: str) -> str {
    let words = line.split(" ")
    let Some(w) = words.first() else { return "" }     // the else block must leave
    w
}

fn main() {
    println(describe(Go(-4)))
    println(describe(Turn { degrees: 45 }))
    println(first_word("carpe diem"))

    let pair = (3, "three")
    let (n, word) = pair
    println("{n} is {word}")

    let maybe: i64? = Some(7)
    if let Some(v) = maybe { println("got {v}") } else { println("nothing") }

    var stack = [1, 2, 3]
    while let Some(top) = stack.pop() { println(top) }
}
```

| Pattern | Example |
|---|---|
| wildcard | `_` |
| binding | `x` |
| literal | `0`, `"a"`, `'c'`, `true`, `-1` |
| range of integers or chars | `1..=9`, `'a'..='z'` |
| variant | `Some(x)`, `Go(n)`, `Turn { degrees }`, `Turn { .. }`, `Stop`, `Command.Stop` |
| tuple | `(a, _)` |
| struct | `Point { x, y }`, `Point { x: 0.0, .. }` |
| constant | `MAX_LIVES` (an uppercase name) |
| alternatives | `A \| B` |
| guard, in `match` arms | `Some(x) if x > 3 => ...` |

A `match` must cover every case (`E0320`). A plain `let` with a pattern that can fail is
`E0322`; use `let ... else`, whose `else` block must not fall through (`E0321`).

## Collections

```ichor
fn main() {
    var xs = [3, 1, 2]
    xs.push(5)
    xs.sort()
    println("{xs} has {xs.len()} items, the first is {xs[0]}")

    let doubled = xs.map(x => x * 2)
    let evens = xs.filter(x => x % 2 == 0)
    let total = xs.fold(0, (acc, x) => acc + x)
    println("{doubled} {evens} {total}")

    var ages: Map<str, i64> = Map.new()
    ages["ada"] = 36                  // inserts or overwrites
    ages["alan"] = 41
    ages["ada"] += 1                  // the key must exist
    for (name, age) in ages { println("{name} is {age}") }
    let unknown = ages.get("grace") else 0     // get returns an Option
    println(unknown)

    var seen: Set<i64> = Set.new()
    let fresh = seen.insert(4)
    let again = seen.insert(4)
    println("{fresh} {again} {seen.has(4)}")   // true false true
}
```

`xs[i]` and `m[k]` panic when the index is out of range or the key is missing; `get`
returns an `Option` instead. Maps and sets iterate in insertion order. The reference is
[stdlib.md](stdlib.md).

## Ownership

Every value has exactly one owner and is destroyed when the owner goes out of scope. Small
plain types (`i64`, `bool`, a `deriving Copy` struct) are copied; everything else (`str`,
`List`, most structs) is **moved** when used as a value, and the old variable is dead
afterwards.

```ichor
fn longest(words: List<str>) -> str {            // read: may look, may not change or keep
    var best = ""
    for w in words {
        if w.len() > best.len() { best = w.clone() }
    }
    best
}

fn add_plural(inout words: List<str>, w: str) {  // exclusive: may modify
    words.push(w + "s")
}

fn into_sentence(own words: List<str>) -> str {  // take: owns the list from here on
    words.join(" ") + "."
}

fn main() {
    var words = ["cat", "horse"]
    add_plural(&words, "dog")          // `&` marks the place handed over for modification
    println(longest(words))            // horse
    let moved = words                  // a move: `words` is dead now
    println(into_sentence(moved))      // cat horse dogs.
    // println(words.len())            // error[E0401]: use of moved value `words`
}
```

There are no stored references: a function always returns an owned value, and a struct field
never points into another value. That is what makes the model sound without lifetime
annotations, and it has a price. Both are discussed in [ownership.md](ownership.md).

`defer expr` runs `expr` when the enclosing block exits by any path, in reverse order of
registration:

```ichor
fn main() {
    println("open")
    defer println("close")
    defer println("flush")
    println("work")
}
```

prints `open`, `work`, `flush`, `close`.

## Traits and generics

```ichor
trait Scored {
    fn score(self) -> i64
    fn grade(self) -> str {                       // a default method
        if self.score() >= 50 { "pass" } else { "fail" }
    }
}

struct Exam { right: i64, wrong: i64 }

impl Scored for Exam {
    fn score(self) -> i64 { self.right * 5 - self.wrong }
}

fn top_score<T: Scored>(items: List<T>) -> i64 {
    var top = i64.MIN
    for it in items { top = max(top, it.score()) }
    top
}

fn largest<T: Ord + Copy>(xs: List<T>) -> T? {
    if xs.is_empty() { return None }
    var best = xs[0]
    for x in xs {
        if x > best { best = x }
    }
    Some(best)
}

struct Pair<A, B> { left: A, right: B } deriving Show

fn main() {
    let exams = [Exam { right: 12, wrong: 3 }, Exam { right: 8, wrong: 0 }]
    println("{top_score(exams)} {exams[1].grade()}")     // 57 fail
    println(largest([4, 9, 2]))                          // Some(9)
    println(Pair { left: 1, right: "one" })
}
```

- Generic arguments are inferred at call sites; the explicit forms are `f<i64>(x)` and
  `List<str>.new()`. Generics are monomorphised, and trait dispatch is static.
- Methods of a generic type are written `impl<T> Stack<T> { ... }`. Bounds can go on the
  `impl` parameters (`impl<K: Hash + Eq, V> Table<K, V>`), and a single method can add its own
  with `where`: `fn sorted(self) -> List<T> where T: Ord`.
- A bound is checked where the generic item is used (`E0602`). Inside a generic body, a type
  parameter has exactly the traits its bounds name.
- A derive on a generic type is conditional: `Pair<i64, str>` is `Eq` when both arguments
  are, and it is not `Copy` because `str` is not.
- A trait may have methods with any receiver mode, static functions, default bodies, generic
  methods and associated types (`type Item`, used as `Self.Item`).
- An `impl Trait for Type` must live in the module that declares the trait or the type
  (`E0603`), and there is at most one per pair (`E0604`).

The built-in traits connect types to the language:

| Trait | Gives you | Derivable |
|---|---|---|
| `Eq` | `==`, `!=` | yes |
| `Ord` | `< <= > >=`, `sort`, `min`, `max` | yes, comparing fields in order |
| `Hash` | use as a `Map` key or `Set` element | yes |
| `Show` | interpolation, `println`, `assert` messages | yes |
| `Copy` | implicit copies instead of moves | yes, if every field is `Copy` |
| `Default` | `T.default()`, `take` | yes |
| `Add Sub Mul Div Rem`, `Neg` | `+ - * / %`, unary `-` | no |
| `Iterator` | `for` | no |
| `Arbitrary` | generation for `prop` | yes |

```ichor
struct Money { cents: i64 } deriving Eq, Show, Copy

impl Add for Money {
    fn add(self, rhs: Money) -> Money { Money { cents: self.cents + rhs.cents } }
}

struct Countdown { left: i64 }

impl Iterator for Countdown {
    type Item = i64
    fn next(inout self) -> i64? {
        if self.left == 0 { return None }
        self.left -= 1
        Some(self.left + 1)
    }
}

fn main() {
    println(Money { cents: 250 } + Money { cents: 175 })   // Money { cents: 425 }
    var countdown = Countdown { left: 3 }
    for n in countdown { println(n) }                      // 3, 2, 1
}
```

## Closures

```ichor
fn apply_twice(f: fn(i64) -> i64, x: i64) -> i64 { f(f(x)) }

fn make_scaler(factor: i64) -> fn(i64) -> i64 { x => x * factor }

fn double(n: i64) -> i64 { n * 2 }

fn main() {
    let add = (a: i64, b: i64) => a + b      // types are needed when nothing implies them
    let triple = make_scaler(3)
    println("{add(2, 3)} {apply_twice(triple, 2)} {apply_twice(double, 5)}")   // 5 18 20

    let xs = [1, 2, 3]
    var total = 0
    xs.each(x => { total += x })             // may modify a captured `var`
    println(total)
}
```

A closure is `x => expr`, `(a, b) => expr` or `() => expr`; the body is an expression, often
a block. A named function can be passed wherever a function value is expected.

There are two kinds, and the difference matters for ownership:

- **Non-escaping.** A closure literal passed directly to a parameter of type `fn(..) -> R`
  borrows what it uses and may modify captured variables. The callee can only call it or
  pass it on; trying to store it is `E0420`. This is the kind `map`, `filter`, `each` take.
- **Escaping.** A closure bound with `let`, stored in a field, returned, or passed to an
  `own f: fn(..)` parameter takes its captures by move (by copy for `Copy` types) and holds
  no borrows. It works on its own copies. It may not use capabilities (`E0512`).

A small helper is the exception. If a closure bound with `let` is only called, or passed to a function
that cannot keep it, it may read the parameters of the function around it:

```ichor
fn count_longer(words: List<str>, least: str) -> u64 {
    let longer = (word: str) => word.len() > least.len()
    words.count(longer)
}

fn main() {
    println(count_longer(["fig", "plum", "cherry"], "kiwi"))    // 1
}
```

Returning or storing `longer` would let it outlive `least`, and is `E0403`.

A `fn` type can declare errors, `fn(str) -> i64 ! ParseError`, and a generic error parameter
lets a caller's failures pass through a higher-order function. The type of a parameter without
`own` can also name capabilities, `f: fn(i64) uses Console`.

## Errors

A function lists what can go wrong after `!`. The caller must do something with a failure:
pass it on with `?`, replace it with `else`, or take it apart with `catch`. The fallback and
the `catch` arms yield the same type as the call.

```ichor
enum RecipeError { NoSuchDish(str), Burnt } deriving Show

fn minutes(dish: str) -> i64 ! RecipeError {
    match dish {
        "toast" => 3,
        "stew" => 90,
        "caramel" => raise Burnt,
        _ => raise NoSuchDish(dish.clone()),
    }
}

fn dinner(first_dish: str, second_dish: str) -> i64 ! RecipeError {
    minutes(first_dish)? + minutes(second_dish)?
}

fn main() {
    println(dinner("toast", "stew") else 0)             // 93
    let planned = dinner("toast", "caramel") catch {
        NoSuchDish(name) => {
            println("no recipe for {name}")
            0
        },
        Burnt => 3,                                     // the toast is still fine
    }
    println(planned)                                    // 3
}
```

Panics are different: they are for bugs (overflow, an index out of range, a failed `assert`
outside a test), cannot be caught, and end the process with status 70. More in
[errors.md](errors.md).

## Capabilities

Nothing in Ichor can print, read a file, look at the clock, read the environment or draw a
random number unless its signature says so with `uses`. The services are `interface`s;
`with` installs an implementation for a block.

```ichor
fn stamp(note: str) -> str uses Clock {
    "[{Clock.now_ms()}] {note}"
}

fn main() {
    println(stamp("started"))       // (main has every host capability)
}

test "stamp uses the installed clock" {
    var clock = FakeClock.new()
    with Clock = &clock {
        assert stamp("x") == stamp("x")     // virtual time does not move by itself
    }
}
```

You can declare your own interfaces and implement them for your own types; that is how
program-specific services such as a database or a mailer are made testable. More in
[capabilities.md](capabilities.md).

## Tests

```ichor
fn clamp_percent(n: i64) -> i64 { n.clamp(0, 100) }

test "clamp_percent leaves ordinary values alone" {
    assert clamp_percent(40) == 40
    assert clamp_percent(-5) == 0, "negative values become zero"
}

prop "clamp_percent always lands in range" (n: i64) {
    let c = clamp_percent(n)
    assert c >= 0 && c <= 100
}
```

`test` and `prop` items sit at the top level of any module and are compiled only by
`ichor test`. A `prop` receives generated arguments and is shrunk to a small counterexample
when it fails. More in [testing.md](testing.md).

## Concurrency

```ichor
fn slow_square(n: i64) -> i64 uses Clock {
    Clock.sleep(50)
    n * n
}

fn main() {
    let (a, b) = gather { slow_square(3), slow_square(4) }      // both at once
    println(a + b)                                              // 25

    let quickest = first { slow_square(5), 0 }                  // the loser is cancelled
    println(quickest)
}
```

Tasks exist only inside `group`, `gather` and `first` blocks, and those blocks wait for
their tasks. More in [concurrency.md](concurrency.md).

## Modules

One file is one module. `import a.b` loads `a/b.ic`, relative to the project root: the
directory holding `ichor.toml` if there is one, otherwise the directory of the entry file.

```
garden/
  main.ic
  plants/
    herbs.ic
```

```ichor
// plants/herbs.ic
pub struct Herb { name: str, height_cm: i64 }

pub fn tallest(herbs: List<Herb>) -> i64 {
    var top = 0
    for h in herbs { top = max(top, h.height_cm) }
    top
}
```

```ichor
// main.ic
import plants.herbs
import plants.herbs.{Herb}

fn main() {
    let bed = [Herb { name: "mint", height_cm: 40 }, Herb { name: "dill", height_cm: 90 }]
    println(herbs.tallest(bed))
}
```

- After `import a.b`, items are reached as `b.item`. `import a.b as c` renames the module;
  `import a.b.{X, f}` brings names in directly.
- Items are private to their module unless marked `pub`. The fields of a `pub` struct are
  public.
- `std.*` modules ship with the compiler (`import std.math` gives `math.PI`). The prelude —
  `Option`, `List`, `println` and the rest listed in [stdlib.md](stdlib.md#prelude) — is
  always in scope.
- `ichor add https://..` brings in a package from a Git repository, and `import textkit` then loads it.
  A package can only reach what you allowed. See [packages](packages.md).

## The command line

| Command | What it does |
|---|---|
| `ichor run FILE [-- ARGS]` | compile and run |
| `ichor build FILE [-o OUT] [--release]` | produce an executable |
| `ichor check FILE` | type and ownership check only |
| `ichor test [FILE\|DIR] [-k TEXT] [--seed N] [--cases N]` | run `test` and `prop` items |
| `ichor emit-c FILE` | print the generated C |

Exit status is `0` on success, `1` for compile errors, failing tests or an error escaping
`main`, and `70` for a panic. Every compile error has a code; they are all listed in
[diagnostics.md](diagnostics.md). All options are in [cli.md](cli.md).
