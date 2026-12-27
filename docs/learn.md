# Learn Ichor

Twelve short lessons, in order. They assume you have written programs in some language, and nothing
else: no knowledge of C, of memory management or of functional programming.

**How to use this page.** Each lesson has one idea, a program to run, a mistake to make on purpose,
and an exercise. Type the programs in rather than reading them. Set up first with
[Getting started](getting-started.md).

**The exercises** are files in [`exercises/`](../exercises/). Each has tests that fail until you
finish the program:

```sh
ichor test exercises/01_functions.ic      # edit the file until this passes
```

A finished version of each is in `exercises/solutions/`. If you see a code such as `E0401`, run
`ichor explain E0401`.

| | Lesson | You learn |
|---|---|---|
| 1 | [Functions and values](#1-functions-and-values) | `fn`, `let`, `var`, types |
| 2 | [Numbers and text](#2-numbers-and-text) | sizes, conversions, `"{x}"` |
| 3 | [Lists and loops](#3-lists-and-loops) | `List`, `for`, `while`, ranges |
| 4 | [Maps](#4-maps) | `Map`, `get`, `else`, `update` |
| 5 | [Structs and methods](#5-structs-and-methods) | your own types, `impl`, `deriving` |
| 6 | [Enums and match](#6-enums-and-match) | alternatives, patterns, `Option` |
| 7 | [Ownership](#7-ownership) | moves, `clone`, `inout`, `own` |
| 8 | [Errors](#8-errors) | `!`, `raise`, `?`, `catch` |
| 9 | [Capabilities](#9-capabilities) | `uses`, `with`, testing without a disk |
| 10 | [Tests and properties](#10-tests-and-properties) | `test`, `prop`, shrinking |
| 11 | [Generics, traits and closures](#11-generics-traits-and-closures) | code for many types |
| 12 | [Tasks](#12-tasks) | `gather`, `group`, channels |

---

## 1. Functions and values

```ichor
fn area(width: i64, height: i64) -> i64 {
    width * height
}

fn main() {
    let width = 4                // cannot change
    var height = 5               // can change
    height += 1
    println(area(width, height))    // 24
}
```

- A function lists the type of each parameter, and after `->` the type of its result.
- The last expression of the body is the result. `return` is only needed to leave early.
- `let` makes a name for a value that stays the same. `var` makes one that you can assign again.
- You rarely write types inside a function. `width` is an `i64`, a 64-bit integer, because nothing
  says otherwise.

**A mistake to try.** Change `width` after the `let`:

```ichor
fn main() {
    let width = 4
    width = 5
    println(width)
}
```

```
error[E0302]: cannot assign to `width`: it is an immutable binding
```

The message on your screen also points at the place and says what to do about it.

**Exercise:** [`01_functions.ic`](../exercises/01_functions.ic)

## 2. Numbers and text

```ichor
fn main() {
    let small: u8 = 200                      // 0 to 255
    let big = i64(small) * 1_000             // a conversion is always written
    println("{small} times a thousand is {big}")    // 200 times a thousand is 200000

    let half = f64(small) / 3.0
    println(half > 66.0)                     // true

    let name = "ada"
    println("{name.to_upper()} has {name.len()} letters")    // ADA has 3 letters
}
```

- Integers have a size and a sign: `u8` is 8 bits without a sign, `i64` is 64 bits with one. `f64`
  is the usual floating point type.
- Numbers of different types do not mix by themselves. `i64(x)` converts when no value can be
  lost. When something could be lost you choose how: `u8.wrap(x)`, `u8.sat(x)` or `u8.try(x)`.
- `{ }` inside a string inserts a value, or any expression.
- `len()` counts bytes, which is the number of letters only for plain English text. Use
  `chars().len()` to count characters.

**A mistake to try.** Overflow does not wrap around quietly. It stops the program and shows the
line:

```ichor
fn main() {
    var level: u8 = 250
    for _ in 0..10 { level += 1 }    // panics after 255
    println(level)
}
```

**Exercise:** [`02_numbers_and_text.ic`](../exercises/02_numbers_and_text.ic)

## 3. Lists and loops

```ichor
fn main() {
    var temperatures = [18, 21, 25]
    temperatures.push(16)

    var sum = 0
    for t in temperatures { sum += t }
    println("{temperatures.len()} readings, sum {sum}")    // 4 readings, sum 80

    for (i, t) in temperatures.enumerate() {
        if t > 20 { println("reading {i} was warm") }      // reading 1 was warm
    }

    for i in 0..3 { print("{i} ") }                        // (0 1 2: the end is left out)
    println("")
    println(temperatures[0])                               // 18
}
```

- `[a, b, c]` is a list. All its items have the same type, here `List<i64>`.
- `for x in list` visits each item. `enumerate()` adds the position, which starts at 0.
- `0..3` stops before 3, and `0..=3` includes it.
- `while condition { }` and `loop { }` also exist. `break` leaves a loop, and `continue` goes on to
  the next round.
- Positions and lengths are `u64`, because they are never negative.

**A mistake to try.** Change a list while you walk over it:

```ichor
fn main() {
    var xs = [1, 2, 3]
    for x in xs { xs.push(x) }
}
```

```
error[E0411]: cannot modify `xs` here: the enclosing `for` loop is iterating over it
```

In many languages this is a crash or an endless loop. Collect the new items in a second list, and
add them after the loop with `xs.extend(more)`.

**Exercise:** [`03_lists.ic`](../exercises/03_lists.ic)

## 4. Maps

```ichor
fn main() {
    var stock: Map<str, i64> = Map.new()
    stock["apple"] = 3
    stock["pear"] = 7

    println(stock["pear"])               // 7
    println(stock.get("fig") else 0)     // 0
    println(stock.has("apple"))          // true

    stock.update("apple", 0, n => { n += 1 })
    stock.update("fig", 0, n => { n += 1 })
    for (fruit, n) in stock { println("{fruit}: {n}") }
    // apple: 4
    // pear: 7
    // fig: 1
}
```

- `stock[key]` stops the program if the key is missing. `get` gives you the choice: `else` supplies
  the value to use instead.
- `update(key, start, change)` changes the value for a key, after putting `start` there if the key
  is new. It is the usual way to count things.
- A map remembers the order in which keys were added.

**A mistake to try.** An empty map or list does not say what it holds, so write the type:

```ichor
fn main() {
    let empty = Map.new()
    println("done")
}
```

```
error[E0304]: cannot infer the key type of this `Map`
```

**Exercise:** [`04_maps.ic`](../exercises/04_maps.ic)

## 5. Structs and methods

```ichor
struct Account { owner: str, cents: i64 } deriving Eq, Show

impl Account {
    fn open(owner: str) -> Account {             // no `self`: called as Account.open(..)
        Account { owner: owner.clone(), cents: 0 }
    }

    fn is_empty(self) -> bool { self.cents == 0 }

    fn deposit(inout self, cents: i64) { self.cents += cents }
}

fn main() {
    var a = Account.open("Lin")
    println(a.is_empty())      // true
    a.deposit(250)
    println(a)                 // Account { owner: Lin, cents: 250 }
}
```

- A struct groups named fields. `impl` adds functions to it.
- `self` is the value the method is called on. A method that changes it says `inout self`.
- `deriving Show` lets you print it, and `deriving Eq` lets you compare with `==`. You choose which
  of these a type has.

**A mistake to try.** Remove `inout` from `deposit`. You get `E0402`, because a plain `self` can only
be read.

**Exercise:** [`05_structs.ic`](../exercises/05_structs.ic)

## 6. Enums and match

A struct has all its fields. An enum is one of several alternatives, each with its own data.

```ichor
enum Payment {
    Cash,
    Card(str),
    Transfer { bank: str, days: i64 },
}

fn describe(p: Payment) -> str {
    match p {
        Cash => "paid in cash",
        Card(number) => "card ending in {number}",
        Transfer { bank, days } if days > 2 => "slow transfer from {bank}",
        Transfer { bank, .. } => "transfer from {bank}",
    }
}

fn first_even(xs: List<i64>) -> i64? {       // `i64?` is an i64 or nothing
    for x in xs {
        if x % 2 == 0 { return Some(x) }
    }
    None
}

fn main() {
    println(describe(Card("4242")))                          // card ending in 4242
    println(describe(Transfer { bank: "KBC", days: 3 }))     // slow transfer from KBC

    match first_even([3, 5, 8]) {
        Some(x) => println("found {x}"),                     // found 8
        None => println("none"),
    }
    println(first_even([3, 5]) else -1)                      // -1
}
```

- `match` picks the first arm that fits, and names the parts of the value.
- There is no `null`. A value that may be absent has the type `T?`, which is an enum with the
  alternatives `Some(value)` and `None`, so you cannot forget to check.
- `if let Some(x) = value { }` is short for a match with one interesting arm.

**A mistake to try.** Leave out an alternative:

```ichor
enum Light { Red, Amber, Green }

fn may_drive(l: Light) -> bool {
    match l {
        Green => true,
        Red => false,
    }
}

fn main() { println(may_drive(Green)) }
```

```
error[E0320]: non-exhaustive match: `Amber` is not covered
```

When you add an alternative later, the compiler finds every `match` that has to change.

**Exercise:** [`06_enums.ic`](../exercises/06_enums.ic)

## 7. Ownership

This is the lesson that is new to most people. One rule explains the rest: **every value has exactly
one owner, and is freed when the owner goes away.**

```ichor
fn main() {
    let a = ["salt", "tea"]
    let b = a                    // the list now belongs to `b`
    println(b.len())             // 2
    let c = b.clone()            // a second, separate list
    println("{b} {c}")           // [salt, tea] [salt, tea]
}
```

`let b = a` does not copy the list. It *moves* it, and `a` cannot be used any more. Numbers, `bool`
and `char` are so small that they are copied instead.

A function says in its signature what it does with each argument:

```ichor
fn count_long(words: List<str>) -> u64 {          // reads: the caller keeps the list
    words.count(w => w.len() > 4)
}

fn add_greeting(inout words: List<str>) {         // modifies the caller's list
    words.push("hello")
}

fn seal(own words: List<str>) -> str {            // takes: the caller gives the list away
    words.join("-")
}

fn main() {
    var words = ["tea", "sugar"]
    println(count_long(words))    // 1
    add_greeting(&words)          // `&` shows that this call may change `words`
    println(words)                // [tea, sugar, hello]
    println(seal(words))          // tea-sugar-hello
}
```

| You write | The function may | You still have it afterwards |
|---|---|---|
| `words: List<str>` | read | yes |
| `inout words: List<str>`, call with `&` | read and change | yes |
| `own words: List<str>` | do anything, also keep it | no |

Start with the first form. Change it only when the compiler or the task asks for it.

**A mistake to try.** Use a value after giving it away:

```ichor
fn main() {
    let a = ["salt", "tea"]
    let b = a
    println(a.len())
    println(b.len())
}
```

```
error[E0401]: use of moved value `a`
```

There are two fixes. Use `b`, or write `a.clone()` if you really want two lists.

**A second mistake to try.** Returning part of something you only read is `E0403`, because the part
still belongs to the caller. Return a copy:

```ichor
fn first_word(words: List<str>) -> str {
    words[0].clone()              // `words[0]` alone is E0403
}

fn main() { println(first_word(["up", "down"])) }    // up
```

**Exercise:** [`07_ownership.ic`](../exercises/07_ownership.ic). [Ownership](ownership.md) has the
complete rules.

## 8. Errors

```ichor
enum AgeError { NotANumber(str), TooOld { limit: i64 } } deriving Show

fn parse_age(text: str) -> i64 ! AgeError {
    let n = i64.parse(text) else raise NotANumber(text.clone())
    if n > 150 { raise TooOld { limit: 150 } }
    n
}

fn sum_of_ages(a: str, b: str) -> i64 ! AgeError {
    parse_age(a)? + parse_age(b)?                // `?`: if it failed, fail the same way
}

fn main() {
    println(sum_of_ages("30", "12") else 0)      // 42
    let n = sum_of_ages("30", "x") catch {
        NotANumber(text) => {
            println("not a number: {text}")      // not a number: x
            -1
        },
        TooOld { limit } => limit,
    }
    println(n)                                   // -1
}
```

- `! AgeError` says that the function can fail, and how. `raise` fails.
- The caller has three choices. `?` passes the error on, `else` uses another value, and `catch`
  looks at which error it was.
- Several error types are written `! IoError | AgeError`.
- An error is something that can happen in a correct program, such as a missing file. A bug is a
  *panic*: it stops the program with a message and cannot be caught.

**A mistake to try.** Call `parse_age("7")` without `?`, `else` or `catch`:

```ichor
enum AgeError { NotANumber(str) } deriving Show

fn parse_age(text: str) -> i64 ! AgeError {
    i64.parse(text) else raise NotANumber(text.clone())
}

fn main() {
    let n = parse_age("7")
    println(n)
}
```

```
error[E0502]: unhandled fallible result: this call can fail with `AgeError`
```

**Exercise:** [`08_errors.ic`](../exercises/08_errors.ic). More in [Errors](errors.md).

## 9. Capabilities

A function that prints, reads a file or looks at the clock says so with `uses`:

```ichor
fn count_todos(path: str) -> u64 ! IoError uses Fs {
    Fs.read(path)?.lines().count(line => line.contains("TODO"))
}

fn report(path: str) uses Fs, Console {
    let n = count_todos(path) catch { e => {
        println("cannot read {path}")
        return
    } }
    println("{path}: {n} to do")
}

fn main() {
    report("no/such/file")       // cannot read no/such/file
}

test "counts lines with a TODO" {
    var files = MemFs.new()      // a file system that lives in memory
    with Fs = &files {
        Fs.write("a.txt", "TODO tea\ndone\nTODO salt")?
        assert count_todos("a.txt")? == 2
    }
}
```

- `Console`, `Fs`, `Clock`, `Env`, `Random` and `Net` are the six services the system provides. `main` has
  all of them, and passes them on to the functions that declare them.
- `with Fs = &files { }` supplies another file system for the length of the block. The function under
  test does not know the difference.
- `with Clock = FakeClock.new()` does the same for time, so a test never has to wait.
- You can define a service of your own with `interface`. See [Capabilities](capabilities.md).

**A mistake to try.** Remove `, Console` from `report`:

```
error[E0510]: `println` needs the `Console` capability
```

Then ask what the program can reach: `ichor audit todos.ic`.

**Exercise:** [`09_capabilities.ic`](../exercises/09_capabilities.ic)

## 10. Tests and properties

```ichor
fn initials(name: str) -> str {
    var out = ""
    for word in name.split(" ") {
        if !word.is_empty() { out.push(word.slice(0, 1)) }
    }
    out
}

test "takes the first letter of each word" {
    assert initials("Grace Hopper") == "GH"
    assert initials("") == ""
}

prop "there are never more initials than letters" (words: List<bool>) {
    let name = words.map(w => if w { "ab" } else { "" }).join(" ")
    assert initials(name).len() <= name.len()
}
```

- `test` blocks stand next to the code. Only `ichor test` compiles them.
- A `prop` states a rule for *any* input. The runner tries 100 random ones. When one breaks the rule,
  it looks for a smaller input that breaks it too, and shows you that one.

**A mistake to find.** `initials` has a bug. Add this and run `ichor test`:

```
prop "works for any name" (name: str) {
    assert initials(name).len() <= name.len()
}
```

The runner finds a name whose first letter is longer than one byte, such as `é`, where
`slice(0, 1)` cuts a letter in half. The fix is to use `word.chars()`.

**Exercise:** [`10_properties.ic`](../exercises/10_properties.ic). More in [Testing](testing.md).

## 11. Generics, traits and closures

```ichor
trait Priced { fn price(self) -> i64 }

struct Book { title: str, pages: i64 }
struct Pen { ink: str }

impl Priced for Book { fn price(self) -> i64 { 500 + self.pages } }
impl Priced for Pen { fn price(self) -> i64 { 150 } }

fn total<T: Priced>(items: List<T>) -> i64 {        // for every T that has a price
    var sum = 0
    for item in items { sum += item.price() }
    sum
}

fn main() {
    let books = [Book { title: "Tides", pages: 120 }, Book { title: "Ferns", pages: 80 }]
    println(total(books))                                  // 1200
    println(total([Pen { ink: "blue" }]))                  // 150

    let long = books.filter(b => b.pages > 100).map(b => b.title.clone())
    println(long)
}
```

- `<T: Priced>` reads "for any type `T` that has the trait `Priced`". The compiler makes a separate,
  fully optimised version for each type you use.
- A trait lists the functions a type must have. `Eq`, `Ord`, `Show` and `Hash` are traits too, and
  `deriving` writes them for you.
- `b => b.pages > 100` is a closure, a small function without a name. `map`, `filter`, `any`, `all`,
  `fold` and `sort_by` take one.

**A mistake to try.** Call `total([1, 2])`. The error is `E0602`: `i64` has no price.

**Exercise:** [`11_generics.ic`](../exercises/11_generics.ic)

## 12. Tasks

```ichor
fn count_vowels(text: str) -> u64 {
    text.bytes().count(b => "aeiou".bytes().contains(b))
}

fn main() {
    let (a, b) = gather { count_vowels("a long text"), count_vowels("another one") }
    println("{a} {b}")                      // 3 5

    let results: Channel<u64> = Channel.new(0)
    let texts = ["one", "two", "three"]
    group {
        for t in texts { spawn { results.send(count_vowels(t)) else {} } }
    }                                       // (waits here for all three)
    results.close()
    var sum: u64 = 0
    for n in results { sum += n }
    println(sum)                            // 5
}
```

- `gather { a, b }` runs its parts at the same time and gives you all the results.
- `group { spawn .. }` starts any number of tasks. The block ends when all of them have finished, so
  no task is ever left running.
- Tasks may read the variables around them, but not change them. They send results through a
  `Channel`, or share a `Mutex` or an `Atomic`.

**A mistake to try.** Add to `sum` inside a `spawn`. You get `E0421`: two tasks changing one variable
is a data race, and it does not compile.

**Exercise:** [`12_tasks.ic`](../exercises/12_tasks.ic). More in [Concurrency](concurrency.md).

---

## What to do next

1. Write something small that you need. [Recipes](recipes.md) shows how to do common jobs.
2. Read a complete program: [`examples/hunt`](../examples/hunt/) searches files like grep does, with
   tests that run the whole program in memory.
3. Keep the [standard library](stdlib.md) open while you work, and set up your
   [editor](../editors/README.md) to see errors as you type.
