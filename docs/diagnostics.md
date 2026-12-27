# Diagnostics

Every compile error has a code. The codes are part of the language definition
([`SPEC.md`](../SPEC.md) §13), so they are stable things to search for. This page lists each
one with a small program that produces it and the usual fix.

Errors are printed on standard error, one block per error:

```
error[E0401]: use of moved value `name`
  --> path/file.ic:12:9
   |
12 |     println(name)
   |             ^^^^ moved on line 11
```

The wording of the message and the notes may change between versions; the code does not.
Warnings use `warning[W....]` and never fail the build.

`ichor explain E0401` prints the entry for a code in the terminal.
For misspelled names and a few other errors, [`ichor fix`](cli.md#fixing-errors) can make the change.

| Range | Area |
|---|---|
| [`E01xx`](#e01xx--syntax) | syntax |
| [`E02xx`](#e02xx--names) | names |
| [`E03xx`](#e03xx--types-and-patterns) | types and patterns |
| [`E04xx`](#e04xx--ownership) | ownership |
| [`E05xx`](#e05xx--errors-capabilities-tasks) | errors, capabilities, tasks |
| [`E06xx`](#e06xx--traits) | traits |
| [`E07xx`, `E09xx`](#e07xx-and-e09xx--tests-and-the-compiler) | tests, and the compiler itself |
| [`W00xx`](#w00xx--warnings) | warnings |

## E01xx — syntax

### E0101 — unexpected token / malformed syntax

```ichor
fn main() {
    let = 5
    println("five")
}
```

The parser met something it could not fit into the grammar; here a `let` with no name.
**Fix:** write what is missing: `let n = 5`. Two common causes are a binary operator at the
start of a continuation line (put it at the end of the line before) and a struct literal bare
in the header of `if`, `while`, `for` or `match` (parenthesise it).

### E0102 — unterminated string, char or block comment

```ichor
fn main() {
    println("no closing quote)
}
```

**Fix:** close it: `println("no closing quote")`. Strings may span lines, so the error is
reported where the text began, not where you expected the line to end. Block comments nest,
so every `/*` needs its own `*/`. Because the rest of the file is swallowed, a few
`E0101` errors usually accompany this one; fix the `E0102` first.

### E0103 — invalid literal

```ichor
fn main() {
    println("a \q escape")
}
```

A bad escape, or a bad digit in a number. **Fix:** use one of the escapes
`\n \t \r \0 \\ \" \{ \} \u{HEX}`, or a raw string `r"a \q escape"` if the backslash is meant
literally.

### E0105 — identifier breaks the case rule

```ichor
fn Double(n: i64) -> i64 { n * 2 }

fn main() {
    println(Double(4))
}
```

Types, traits, interfaces, enum variants, generic parameters and constants start with an
uppercase letter. Functions, variables, parameters, fields and modules start with a lowercase
letter or `_`. **Fix:** `fn double(n: i64) -> i64`.

### E0106 — nested too deeply

An expression, block, type or pattern is nested more than 1000 levels deep. In practice only
generated code gets there. **Fix:** split it up with intermediate `let` bindings or functions.

## E02xx — names

### E0201 — unknown name

```ichor
fn main() {
    let total = 3
    println(totl)
}
```

No variable, function, type, module, variant or `Type.member` of that name is in scope.
**Fix:** correct the spelling (`total`), declare it, or `import` it. A missing field or method
on a *value* is [`E0305`](#e0305--not-callable--no-such-field-or-method) instead. `deriving Json`
is this error until the module has `import std.json`.

### E0202 — duplicate definition

```ichor
fn area(w: i64, h: i64) -> i64 { w * h }
fn area(r: i64) -> i64 { 3 * r * r }

fn main() {
    println(area(2, 3))
}
```

There is no overloading. **Fix:** give the two items different names: `rect_area`,
`circle_area`. (Shadowing a local with a new `let` is allowed and is not this error.)

### E0203 — import not found / import of private item

```ichor
import tools.wrench

fn main() {
    println("tightening")
}
```

`import a.b` looks for `a/b.ic` under the project root: the directory holding `ichor.toml`,
or else the directory of the entry file. **Fix:** check the path. If the module exists and an
item in `import a.b.{X}` is refused, mark the item `pub` in its module.

### E0204 — ambiguous name

```ichor
enum Lamp { On, Off }
enum Valve { Open, Off }

fn is_dark(l: Lamp) -> bool {
    match l {
        On => false,
        Off => true,
    }
}

fn main() {
    println(is_dark(Lamp.On))
}
```

Two enums in scope have a variant `Off`, so the bare name does not say which is meant.
**Fix:** qualify it: `Lamp.Off => true`.

### E0205 — a package is missing, changed or badly described

```ichor
import textkit

fn main() {
    println(textkit.shout("hey"))
}
```

```
error[E0205]: the package `textkit` is not installed
 --> main.ic:1:1
  |
1 | import textkit
  | ^^^^^^^^^^^^^^ run `ichor add` to download it
```

The packages in `.ichor/packages/` have to be exactly the ones in `ichor.lock`, and those in
`ichor.toml`. **Fix:** run `ichor add`. If somebody edited an installed package, delete its
directory first. The same code marks a mistake in `ichor.toml`, such as an unknown setting. See
[packages](packages.md).

## E03xx — types and patterns

### E0301 — type mismatch

```ichor
fn main() {
    let count: i64 = "seven"
    println(count)
}
```

**Fix:** make the two sides agree. Nothing converts implicitly, including between number
types: `1 + 2.0` is this error too; write `f64(n) + 2.0`. To turn text into a number use
`i64.parse(text)`.

### E0302 — assignment to an immutable binding

```ichor
fn main() {
    let total = 10
    total += 5
    println(total)
}
```

**Fix:** declare it with `var`: `var total = 10`.

### E0303 — wrong number of arguments or generic arguments

```ichor
fn add(a: i64, b: i64) -> i64 { a + b }

fn main() {
    println(add(1))
}
```

**Fix:** pass what the signature asks for: `add(1, 2)`. There are no default or optional
parameters.

### E0304 — cannot infer type

```ichor
fn main() {
    let names = List.new()
    println("ready")
}
```

Nothing says what the list holds. **Fix:** annotate: `let names: List<str> = List.new()`, or
`List<str>.new()`. The same goes for a closure bound with `let`, whose parameters need types:
`let twice = (n: i64) => n * 2`.

### E0305 — not callable / no such field or method

```ichor
struct Point { x: i64, y: i64 }

fn main() {
    let p = Point { x: 1, y: 2 }
    println(p.z)
}
```

**Fix:** use a field or method the type has (`p.y`). If you meant a trait method, the trait
must be implemented for the type.

### E0306 — missing or unknown field in struct literal

```ichor
struct Point { x: i64, y: i64 }

fn main() {
    let p = Point { x: 1 }
    println(p.x)
}
```

**Fix:** give every field, `Point { x: 1, y: 0 }`, or take the rest from another value with
`Point { x: 1, ..other }`.

### E0307 — `break`/`continue` outside a loop, `return` type mismatch, or missing `main`

```ichor
fn main() {
    let ready = true
    if ready { break }
    println("done")
}
```

**Fix:** `break` and `continue` belong in `while`, `for` or `loop`; to leave a function use
`return`. The same code is reported when a `return e` does not match the declared return
type, and when the entry file has no `fn main()`.

### E0310 — lossy conversion written as `T(x)`

```ichor
fn main() {
    let big: i64 = 300
    let small = u8(big)
    println(small)
}
```

`T(x)` is only for conversions that cannot lose anything. **Fix:** say which lossy
conversion you mean: `u8.wrap(big)` truncates, `u8.sat(big)` clamps, and `u8.try(big)` gives
a `u8?` that is `None` when the value does not fit. From a number to a character it is `char.try(n)`.

### E0311 — literal out of range for its type

```ichor
fn main() {
    let level: u8 = 300
    println(level)
}
```

**Fix:** use a type that holds the value (`u16`) or a value that fits the type.

### E0320 — non-exhaustive `match`/`catch`

```ichor
enum Light { Red, Amber, Green }

fn may_go(l: Light) -> bool {
    match l {
        Red => false,
        Green => true,
    }
}

fn main() {
    println(may_go(Green))
}
```

**Fix:** handle the missing case (`Amber => false`), or add a `_ =>` arm if a default is
really what you want. For `catch`, every type in the error set needs an arm.

### E0321 — `let ... else` block does not diverge

```ichor
fn main() {
    let maybe: i64? = None
    let Some(n) = maybe else { println("nothing") }
    println(n)
}
```

If the pattern fails there is no `n`, so the `else` block must not fall through. **Fix:** end
it with `return`, `break`, `continue`, `raise` or `panic(..)`:
`let Some(n) = maybe else { return }`.

### E0322 — refutable pattern in plain `let`

```ichor
fn main() {
    let maybe: i64? = Some(4)
    let Some(n) = maybe
    println(n)
}
```

The pattern can fail and nothing says what to do then. **Fix:** `let Some(n) = maybe else {
return }`, or `if let Some(n) = maybe { ... }`, or a `match`.

### E0330 — recursive type has infinite size

```ichor
struct Link { value: i64, next: Link? }

fn main() {
    println("chain")
}
```

A `Link` would contain a `Link`, without end. **Fix:** put the recursion behind `Box`,
`List` or `Map`: `next: Option<Box<Link>>`.

### E0331 — a generic needs endlessly many instances

```ichor
fn grow<T>(x: T, n: i64) -> i64 {
    if n == 0 { 0 } else { grow([x.clone()], n - 1) }
}

fn main() {
    println(grow(1, 3))
}
```

Each generic instance is compiled separately, and here every call needs an instance for a
longer list type: `i64`, `List<i64>`, `List<List<i64>>` and so on. **Fix:** make the recursive
call at the same type, or wrap the growing part in an enum. The same code is reported for a
type that contains itself at an ever larger type argument.

## E04xx — ownership

The rules behind these are explained in [ownership.md](ownership.md).

### E0401 — use of a moved (or maybe-moved) value

```ichor
fn main() {
    let notes = ["do", "re"]
    let kept = notes
    println(notes.len())
    println(kept.len())
}
```

`notes` was moved into `kept` and is dead. **Fix:** use the new owner (`kept.len()`), or
copy on purpose with `let kept = notes.clone()`. The same code is reported when a value was
moved on only some paths, and when a loop body moves a variable declared outside the loop.

### E0402 — mutation of a read-only parameter or frozen place

```ichor
fn add_note(notes: List<str>, n: str) {
    notes.push(n.clone())
}

fn main() {
    var notes = ["do"]
    add_note(notes, "re")
    println(notes.len())
}
```

A plain parameter is read-only. **Fix:** ask for exclusive access and mark the call site:
`fn add_note(inout notes: List<str>, n: str)` and `add_note(&notes, "re")`.

### E0403 — cannot move out of a borrow, element, or field

```ichor
fn first_note(notes: List<str>) -> str {
    notes[0]
}

fn main() {
    println(first_note(["do", "re"]))
}
```

Returning `notes[0]` would take a `str` out of a list the function does not own. **Fix:**
copy it, `notes[0].clone()`; or take ownership of the list (`own notes`) and remove the
element, `notes.remove(0)`. For fields and other places, `replace(&place, new)`,
`take(&place)` and `swap(&a, &b)` move a value out while leaving one behind.

### E0404 — `inout` argument is not a mutable place marked `&`

```ichor
fn bump(inout n: i64) { n += 1 }

fn main() {
    var count = 0
    bump(count)
    println(count)
}
```

**Fix:** `bump(&count)`. The argument must also be mutable: a `var`, not a `let`, and a
place, not a temporary. Writing `&` on an argument whose parameter is not `inout` is the same
error.

### E0408 — `deriving Copy` on a type with non-`Copy` fields

```ichor
struct Tag { label: str, weight: i64 } deriving Copy

fn main() {
    println("tagged")
}
```

A `str` is not `Copy`, so a struct that contains one cannot be. **Fix:** drop `Copy` and use
`.clone()` where a copy is wanted, or keep only `Copy` fields.

### E0410 — overlapping exclusive access in one call

```ichor
fn main() {
    var cells = [1, 2, 3]
    swap(&cells[0], &cells[2])
    println(cells)
}
```

Two elements of one list always count as overlapping, because the compiler does not reason
about index values. **Fix:** use the operation the collection provides: `cells.swap(0, 2)`.
In general, pass places that are distinct variables or distinct fields.

### E0411 — access to a place frozen by a `for`, `match`, `with` or task block

```ichor
fn main() {
    var queue = [1, 2, 3]
    for q in queue {
        if q == 2 { queue.push(4) }
    }
    println(queue)
}
```

The loop is borrowing `queue`, so the body may not change it. **Fix:** collect the changes and
apply them after the loop:

```ichor
fn main() {
    var queue = [1, 2, 3]
    var extra: List<i64> = List.new()
    for q in queue {
        if q == 2 { extra.push(4) }
    }
    queue.extend(extra)
    println(queue)
}
```

The same code is reported for using the scrutinee inside a `match &place`, the variable lent
by `with I = &place`, and a variable that tasks are borrowing.

### E0420 — non-escaping closure escapes

```ichor
fn remember(f: fn(i64) -> i64) -> fn(i64) -> i64 {
    f
}

fn main() {
    let double = remember(n => n * 2)
    println(double(4))
}
```

A plain `fn` parameter may hold borrows of the caller's variables, so it can only be called
or passed on. **Fix:** take it with `own`, which makes the caller hand over a closure that
owns its captures: `fn remember(own f: fn(i64) -> i64) -> fn(i64) -> i64`.

### E0421 — task body mutates a captured variable

```ichor
fn main() {
    var finished = 0
    group {
        spawn { finished += 1 }
        spawn { finished += 1 }
    }
    println(finished)
}
```

Tasks borrow the surrounding variables read-only. **Fix:** share the state through a type
made for it: `let finished = Atomic.new(0)` and `let _ = finished.add(1)`, or a `Mutex`, or
send results over a `Channel`.

## E05xx — errors, capabilities, tasks

See [errors.md](errors.md), [capabilities.md](capabilities.md) and
[concurrency.md](concurrency.md).

### E0501 — `raise`/`?` of an error type not in the function's error set

```ichor
struct TooLong { len: u64 } deriving Show

fn checked_len(name: str) -> u64 ! ParseError {
    if name.len() > 8 { raise TooLong { len: name.len() } }
    name.len()
}

fn main() {
    println(checked_len("ab") else 0)
}
```

**Fix:** add the type to the signature, `-> u64 ! ParseError | TooLong`, or handle the error
inside the function. The same applies to `?`: every error the call can produce must be in
the enclosing function's set, and a function with no `!` cannot use `?` on a fallible call
at all.

### E0502 — unhandled fallible result

```ichor
fn main() {
    let n = i64.parse("12")
    println("parsed")
}
```

A fallible result must be dealt with where the call is made. **Fix:** choose one:
`i64.parse("12")?` to pass the error on, `i64.parse("12") else 0` for a fallback,
`catch { ... }` to handle it, or `try i64.parse("12")` to get a `Result` value.

### E0503 — `try` on a multi-type error set

```ichor
struct Cold { degrees: i64 }
struct Wet { percent: i64 }

fn forecast(day: i64) -> i64 ! Cold | Wet {
    if day == 1 { raise Cold { degrees: -4 } }
    if day == 2 { raise Wet { percent: 90 } }
    day
}

fn main() {
    let r = try forecast(3)
    println("checked")
}
```

`Result<T, E>` has room for one error type. **Fix:** use `catch` instead, or wrap the call in
a function whose set has a single type (for instance an enum with one variant per failure).

### E0510 — capability used without `uses` or an enclosing `with`

```ichor
fn greet(name: str) {
    println("hello, {name}")
}

fn main() {
    greet("Ines")
}
```

`println` is `Console.println`, and `greet` does not say it uses the console. **Fix:**
`fn greet(name: str) uses Console`. Every caller then needs the capability too, up to `main`
(which has all host capabilities) or a `with Console = ... { }` block.

### E0511 — `with` handler does not implement the interface

```ichor
struct Quiet { level: i64 }

fn main() {
    let q = Quiet { level: 0 }
    with Console = q {
        println("shh")
    }
}
```

**Fix:** install a value whose type has an `impl Console for ...`, or write that impl for
`Quiet`.

### E0512 — escaping closure uses a capability

```ichor
fn main() {
    let report = (n: i64) => println("reading {n}")
    report(4)
}
```

A closure bound with `let` is an owned value that could outlive the handler it would call.
**Fix:** make it a named function that declares the capability,
`fn report(n: i64) uses Console { ... }`, or pass the closure literal directly to a
non-escaping parameter, where it is charged to the enclosing function:
`readings.each(n => println("reading {n}"))`.

### E0513 — a package reaches something without permission

```ichor
import textkit

fn main() {
    println(textkit.shout("hey"))
}
```

```
error[E0513]: the package `textkit` reaches `Fs.read`, which it has no permission for
 --> .ichor/packages/textkit/words.ic:2:60
  |
2 | pub fn count_file(p: str) -> u64 ! IoError uses Fs { count(Fs.read(p)?) }
  |                                                            ^^^^^^^^^^ in `count_file`; if that is fine, run `ichor add` to allow it
```

`[permissions]` in `ichor.toml` says what each package may reach, and this package has code that
reaches more. It counts even if your program never calls that function. **Fix:** look at the
place. If you agree, run `ichor add` and answer `y`, or write `textkit = ["Fs.read"]` under `[permissions]`
yourself. If not, go back with `ichor add textkit --rev v1.0.0`. See [packages](packages.md).

### E0520 — `spawn` outside a `group`

```ichor
fn tick() -> i64 { 1 }

fn main() {
    spawn tick()
    println("started")
}
```

A task needs a block that will wait for it. **Fix:** `group { spawn tick() }`.

## E06xx — traits

### E0601 — impl is missing methods or has mismatched signatures

```ichor
trait Solid {
    fn volume(self) -> f64
    fn label(self) -> str
}

struct Cube { side: f64 }

impl Solid for Cube {
    fn volume(self) -> f64 { self.side * self.side * self.side }
}

fn main() {
    println(Cube { side: 2.0 }.volume())
}
```

**Fix:** implement every method that has no default body, with the trait's exact signature:
add `fn label(self) -> str { "cube" }`.

### E0602 — trait bound not satisfied / no impl for this type

```ichor
struct Crate { kg: i64 }

fn main() {
    var load = [Crate { kg: 30 }, Crate { kg: 12 }]
    load.sort()
    println(load.len())
}
```

`sort` needs `T: Ord`, and `Crate` has no ordering. **Fix:** derive or implement the trait:
`struct Crate { kg: i64 } deriving Eq, Ord`; or avoid the bound with
`load.sort_by((a, b) => a.kg.cmp(b.kg))`. A type can derive a trait only if every field has it: for
`deriving Json`, add it to the types of the fields too.

### E0603 — orphan impl

```ichor
impl Neg for bool {
    fn neg(self) -> bool { !self }
}

fn main() {
    println(-true)
}
```

An `impl Trait for Type` must be in the module that declares the trait or the module that
declares the type; here both come from elsewhere. **Fix:** wrap the type in a struct of your
own and implement the trait for that, or declare your own trait.

### E0604 — duplicate impl

```ichor
trait Sound { fn noise(self) -> str }

struct Cat { name: str }

impl Sound for Cat {
    fn noise(self) -> str { "mew" }
}

impl Sound for Cat {
    fn noise(self) -> str { "purr" }
}

fn main() {
    println(Cat { name: "Tib" }.noise())
}
```

**Fix:** keep one impl per trait and type.

## E07xx and E09xx — tests and the compiler

### E0701 — invalid `test`/`prop` item

```ichor
struct Dial { position: u8 } deriving Eq, Show

fn main() {}

prop "a dial has a position" (d: Dial) {
    assert d.position >= 0
}
```

Property parameters are generated, so their types need `Arbitrary`. **Fix:**
`struct Dial { position: u8 } deriving Eq, Show, Arbitrary`. Types that cannot be generated
(a `Channel`, a function) cannot be property parameters; build them inside the body.

### E0999 — valid Ichor, not implemented by this compiler version yet

This is not a mistake in your program. The construct is part of the language, and the
compiler you are running does not support it yet; the message names the construct. The
README's Status section lists what the current version covers.

## W00xx — warnings

### W0001 — unreachable match arm

```ichor
fn size(n: i64) -> str {
    match n {
        0 => "none",
        _ => "some",
        1 => "one",
    }
}

fn main() { println(size(1)) }    // some
```

Arms are tried from the top, and the ones before this arm already take every value it could
match. **Fix:** move the arm up, or remove it.

### W0002 — a number in braces inside a string

```ichor
fn main() {
    println("a{2}")          // a2
    println(r"a{2}")         // a{2}
    println("a\{2}")         // a{2}
}
```

Braces in a string insert the value of an expression, and `2` is one, so the braces disappear.
In a pattern or a template that is rarely what was meant. **Fix:** use a raw string, `r"a{2}"`,
or escape the brace, `"a\{2}"`.
