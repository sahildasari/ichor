# The Ichor Language — Specification (v1)

Ichor is a statically typed, compiled, memory-safe systems language with no garbage
collector and no lifetime annotations. Source files end in `.ic`. The compiler (`ichor`)
translates Ichor to C11 and uses the system C compiler (gcc or clang) to produce native code.

This document is the contract. If the compiler and this document disagree, one of them has
a bug; fix whichever is wrong and keep them in step. Sections marked **(stretch)** are not
required for 1.0.

Design pillars:

1. **Sound by construction.** References are second-class: they exist only as parameter
   passing modes and lexically scoped bindings. They are never stored in a field, a
   collection, a closure that escapes, or a return value. So there is nothing that can
   dangle, and no runtime ownership check is ever needed.
2. **Capabilities, not ambient authority.** A function that touches the outside world says
   so with `uses`. Tests swap implementations with `with`.
3. **Errors are values with sets.** `-> T ! A | B` lists exactly what can go wrong.
4. **No silent data loss.** Arithmetic overflow panics; lossy conversions must be named.
5. **Testing is part of the language.** `test` and `prop` (property tests with shrinking).
6. **Structured concurrency.** Tasks never outlive the block that started them.

---

## 1. Lexical structure

- Source is UTF-8 (a byte order mark at the start is ignored). Identifiers: `[A-Za-z_][A-Za-z0-9_]*`.
- **Case rule (enforced, `E0105`):** type names, trait names, interface names, enum variants,
  generic parameters and constants start with an uppercase letter. Functions, variables,
  parameters, fields and modules start with a lowercase letter or `_`.
- Comments: `// line`, `/// doc line`, `/* block */` (block comments nest).
- Keywords: `fn let var if else match for in while loop break continue return struct enum
  trait impl interface uses with raise catch import pub as const test prop assert defer
  own inout self Self true false deriving type group spawn gather first where try`.
  `group`, `gather` and `first` are keywords only when directly followed by `{` at the start
  of an expression; anywhere else they are ordinary identifiers (`xs.first()`, `let first = 1`).
  `try` may also be used as a member name after `.` (`i64.try(x)`).
- Integer literals: `42`, `1_000`, `0xff`, `0b1010`, `0o17`. Float literals: `1.0`, `2.5e-3`
  (a float literal always has a digit on both sides of the `.`, or an exponent).
- Char literals: `'a'`, `'\n'`, `'\''`, `'\\'`, `'\u{1F600}'`.
- String literals: `"..."` with escapes `\n \t \r \0 \\ \" \{ \} \u{HEX}`. Strings may span lines.
  **Interpolation:** `{expr}` inside a string literal evaluates `expr` and inserts its `Show`
  text: `"hi {name}, you are {age + 1}"`. Use `\{` for a literal brace.
  Raw strings: `r"..."` (no escapes, no interpolation).

### Statement termination

A statement ends at a newline, a `;`, or before a closing `}`. Newlines are ignored:

- inside `( ... )` and `[ ... ]`;
- after a token that cannot end an expression: a binary operator, `=`, `,`, `.`, `=>`, `->`,
  `:`, `!` in a signature, an opening bracket, or a keyword that needs more (`else`, `in`, ...);
- before a line whose first token is `.` (method chain), `else`, or `catch`.

So a binary operator that continues an expression goes at the **end** of the line.
Inside `{ ... }` lists (struct fields, enum variants, struct literals, match arms), items are
separated by `,` or by newlines; a trailing comma is allowed. The members of an `impl`, `trait`
or `interface` body each start on a new line.

A struct literal `Name { ... }` may not appear unparenthesised in the header of `if`,
`while`, `for` or `match` (the `{` would be read as the body). A handler in the header of a
`with` may be a struct literal or the name of a unit struct followed by the body
(`with Log = Silent { f() }`): `{ name: ..` and `{ ..base` start a literal, and `{ }` and
`{ a, b }` do when a `{`, `,` or `.` follows the closing brace; anything else is the body.

`f<T>(x)`: after a name, `<` starts a generic argument list if what follows parses as a
comma-separated type list, a `>`, and then one of `(`, `{`, `.`. Otherwise it is "less than".

---

## 2. Types

| Type | Meaning |
|---|---|
| `i8 i16 i32 i64 u8 u16 u32 u64` | fixed-width integers |
| `f32 f64` | IEEE floats |
| `bool`, `char` | `char` is one Unicode scalar value |
| `str` | owned, growable UTF-8 text |
| `()` | unit |
| `Never` | the type of expressions that do not return (`return`, `raise`, `panic(..)`, `break`) |
| `(A, B, ...)` | tuple; fields `.0`, `.1` |
| `List<T>` | owned growable array. Literal: `[a, b, c]` |
| `Map<K, V>`, `Set<T>` | hash map / set, **iterates in insertion order**; `K: Hash + Eq` |
| `Option<T>` or `T?` | `Some(x)` / `None` |
| `Result<T, E>` | `Ok(x)` / `Err(e)` |
| `Box<T>` | one heap-allocated owned `T` (needed for recursive types) |
| `fn(A, B) -> R` | function / closure type. May carry `! E` and `uses C` |
| user `struct`, `enum` | nominal |

There are no null values, no implicit conversions, and no untyped values.

### Literals and inference

Local types are inferred. An integer literal takes its type from context (annotation,
parameter type, the other operand, another branch of the same `if`, `match` or `catch`); with no constraint it is `i64`. A float literal is `f64`
unless context says `f32`. A literal that does not fit its type is `E0311`.
The counter of `for i in 0..8`, a range of two literals, is `i64` like any other undecided
integer, unless the body of the loop is only correct when it is a `u64` (as in `xs[i]`): then
it is a `u64`.
Function signatures (parameter and return types) are always written out.

### Conversions (no `as`)

- `T(x)` — **lossless only.** Allowed when every value of the source type is representable in
  `T`: widening ints (`u8`→`u32`, `u32`→`i64`), any int → `f64`, int ≤ 16 bits → `f32`,
  `f32`→`f64`, `char`→`u32`, `u8`→`char`. Anything else is `E0310`.
- `T.wrap(x)` — int → int, two's-complement truncation.
- `T.sat(x)` — int or float → int, clamps to `T`'s range (NaN → 0).
- `T.try(x)` — int or float → `T?`; `None` if `x` is not exactly representable.
  `char.try(x)` — int → `char?`; `None` if `x` is not a Unicode scalar value (a surrogate, or above U+10FFFF).
- `f32.from(x)`/`f64.from(x)` — nearest float for any numeric.
- `str` ↔ numbers: `x.show()`, `i64.parse(s) -> i64 ! ParseError`, likewise for all numeric types.
- Each integer type has `T.MIN`, `T.MAX`.

---

## 3. Expressions and operators

Precedence, lowest to highest (all binary operators are left-associative unless noted):

| Level | Operators |
|---|---|
| 1 | `else` (default), `catch { ... }` — postfix forms, see §8 |
| 2 | `\|\|` |
| 3 | `&&` |
| 4 | `== != < <= > >=` (non-associative) |
| 5 | `..` `..=` (ranges, non-associative) |
| 6 | `\|` |
| 7 | `^` |
| 8 | `&` |
| 9 | `<< >>` |
| 10 | `+ - +% -%` |
| 11 | `* / % *%` |
| 12 | unary `-` `!` `~` |
| 13 | postfix: `?`, `.name`, `.0`, call `()`, index `[]` |

- `+ - *` and unary `-` on integers **panic on overflow** in every build mode.
  `+% -% *%` wrap. `/` and `%` panic on division by zero (and `MIN / -1`).
  `<<`/`>>` panic if the count is ≥ the bit width.
- Both operands of an arithmetic or comparison operator must have the same type.
- `+` on `str` concatenates (produces a new `str`).
- `==`/`!=` need `Eq`; `< <= > >=` need `Ord`. They work on all built-in types, and on user
  types that implement or derive the trait.
- `&&`, `||` short-circuit. `!` is boolean not; `~` is bitwise not.
- Assignment `=`, `+= -= *= /= %= &= |= ^= <<= >>=` are statements, not expressions.

**Everything block-like is an expression.** A block `{ ... }` evaluates to its last
expression statement, or `()` if it ends with a non-expression statement.
`if c { a } else { b }`, `match`, and `loop { ... break v ... }` are expressions.
`if` without `else` has type `()`.

---

## 4. Declarations

```ichor
import std.text
import shapes.geometry as geo
import shapes.geometry.{Shape, area}

const MAX_ROWS: u64 = 25

struct Point { x: f64, y: f64 } deriving Eq, Show, Copy

enum Shape {
    Circle(f64),
    Rect { w: f64, h: f64 },
    Empty,
} deriving Show

type Grid = List<List<i64>>

pub fn area(s: Shape) -> f64 {
    match s {
        Circle(r) => 3.14159 * r * r,
        Rect { w, h } => w * h,
        Empty => 0.0,
    }
}

impl Point {
    fn origin() -> Point { Point { x: 0.0, y: 0.0 } }     // static: Point.origin()
    fn norm(self) -> f64 { (self.x * self.x + self.y * self.y).sqrt() }
    fn shift(inout self, dx: f64) { self.x += dx }
}
```

- `let x = e` binds immutably; `var x = e` binds mutably. `let x: T = e` annotates.
  Shadowing is allowed. Assigning to a `let` binding or through it is `E0302`.
- Struct literal: `Point { x: 1.0, y: 2.0 }`; shorthand `Point { x, y }`;
  update `Point { x: 9.0, ..p }` (takes the remaining fields from `p`, consuming `p` if it is not `Copy`).
- Enum variants are constructors in the enclosing module's scope, ML-style: write `Circle(1.0)`
  and `Empty`. The qualified form `Shape.Circle(1.0)` is always allowed and is required when
  two enums in scope share a variant name (`E0204` if a bare use is ambiguous).
- A function body is a block; the value of the block is the return value. `return e` exits early.
- `fn f()` with no `->` returns `()`.
- Items are private to their module unless marked `pub`. Struct fields are public whenever
  the struct is.
- Generics: `fn first<T>(xs: List<T>) -> T?`, `struct Pair<A, B> { a: A, b: B }`,
  `enum Tree<T> { Leaf, Node(Box<Tree<T>>, T, Box<Tree<T>>) }`. Bounds: `<T: Ord + Show>`.
  Generic arguments are inferred at call sites; explicit form `f<i64>(x)`, `List<str>.new()`,
  `x.method<U>()`. Generics are monomorphised.
  - Methods of a generic type are written `impl<T> Stack<T> { ... }`: the `impl` declares its
    own parameters and applies each of them once, in declaration order, to the type. Bounds may
    be written on the `impl` parameters (`impl<K: Hash + Eq, V> Table<K, V>`), and a method may
    add bounds for itself with `where` (`fn sorted(self) -> List<T> where T: Ord`) or take
    generic parameters of its own. A method name may be defined once per type, over all its
    `impl` blocks (`E0202`).
  - An `impl` without a trait is for the structs and enums of the same module; methods for a
    built-in type come from a trait (`E0999` otherwise).
  - A bound is checked where the generic item is used (`E0602`): at each call of a generic
    function, and wherever a generic struct or enum with bounded parameters is named or
    constructed. Inside a generic body a parameter has exactly the traits of its bounds.
  - Wrong number of generic arguments is `E0303`; arguments that cannot be inferred from the
    call's arguments or the expected type (`let xs = []`, `None` with no context) are `E0304`.
- A recursive type without indirection (`Box`, `List`, `Map`, `Option<Box<..>>`) is `E0330`.
- The instances of a generic must be finitely many. A function that calls itself with an ever
  larger type argument (`fn grow<T>(x: T) { grow((x, x)) }`, "polymorphic recursion") and a
  type that contains itself at an ever larger type argument
  (`struct Nest<T> { inner: Box<Nest<Nest<T>>>? }`) are `E0331`.
- `const` initialisers are compile-time constant expressions (literals, operators, other consts).
  There are no mutable globals.

### Modules

One file is one module. `import a.b` loads `a/b.ic` relative to the project root (the directory
holding `ichor.toml`, else the directory of the entry file). After `import a.b`, refer to
items as `b.item`. `import a.b as c` renames; `import a.b.{X, f}` brings names in bare.
`std.*` modules ship with the compiler. The prelude is always in scope (§12).

### Packages

A *package* is a directory of modules with an `ichor.toml` that has a `name`. A project lists the packages
it uses in its own `ichor.toml`, a subset of TOML (strings, lists of strings, inline tables, comments):

```toml
name = "app"                  # required for a package, optional for a program
version = "1.0.0"             # optional

[dependencies]
textkit = { git = "https://git.example.com/ana/textkit", rev = "v1.2.0" }

[permissions]
textkit = ["Fs.read", "Clock"]
```

- `rev` is a tag or a full commit. Branches are not possible, because they move. Any other setting or
  section is `E0205`.
- `import textkit` loads the package's `lib.ic`, `import textkit.words` its `words.ic`. A name that is
  both a file of the project and a module of a package is `E0204`. Inside a package, imports are relative to
  the package, or name a package in its own `[dependencies]`. It cannot import modules of the project.
- A program contains one package of each name. Two addresses for one name are an error of `ichor add`, and so are
  two `rev`s, unless the project itself lists the package: then its choice counts for all.
- **Permissions.** For each package in a program, take every function in its loaded modules (a private `main`
  excepted, which nobody can import) and everything these can call, in any package. If that reaches a method of a host capability (§9) that
  `[permissions]` does not grant to this package, by `"Fs.read"` or `"Fs"`, the program is rejected
  with `E0513`. The error names the package, the method and the functions on the way. It does not matter
  whether the program calls the function. A package that is not listed may reach nothing. Only the `[permissions]` of
  the project count, not those of its packages. A permission says which method, not which file or address.
  A closure that the project passes in counts as the project's code.
- `ichor add` (§13) installs packages in `.ichor/packages/NAME/` and writes `ichor.lock`, which has for each
  package the address, the `rev`, the commit, and a SHA-256 hash over the names and contents of its files.
  No other command goes online for a package. Every compilation compares the installed files with the hash. A package that is
  missing, was changed, or is not the one in `ichor.toml` is `E0205`.
- Of a repository only `ichor.toml`, licence files and the `.ic` files that an `import` can name are installed;
  `tests/` and `examples/` at its top are not, nor are symbolic links.
Import cycles are allowed between modules for types and functions.

---

## 5. Control flow and patterns

```ichor
if x > 0 { a() } else if x < 0 { b() } else { c() }
while cond { ... }
loop { ... if done { break } }          // `break value` makes loop an expression
for i in 0..n { ... }                   // also 0..=n
for x in xs { ... }                     // List: x borrows each element
for (k, v) in map { ... }               // Map, insertion order
for c in s.chars() { ... }
for c in 'a'..='z' { ... }              // chars; steps over the surrogates
for (i, x) in xs.enumerate() { ... }
for x in &xs { x += 1 }                 // mutable iteration (List only), see §6
```

`break` and `continue` apply to the innermost loop. Labels: **(stretch)**.

### Patterns

Used in `match`, `if let`, `while let`, `let`, `let ... else`, `for`, closure parameters. A
pattern as a closure parameter must be irrefutable and works like a one-armed `match` on the
argument (§6 rule 5): `ps.map(((n, s)) => "{n}{s}")` only borrows the parts of each pair.

| Pattern | Example |
|---|---|
| wildcard | `_` |
| binding (lowercase) | `x` |
| literal | `0`, `"a"`, `'c'`, `true`, `-1` |
| range (ints, chars) | `1..=9`, `'a'..='z'` |
| variant | `Some(x)`, `Circle(r)`, `Rect { w, h }`, `Rect { w, .. }`, `Empty`, `Shape.Empty` |
| tuple | `(a, _)` |
| struct | `Point { x, y }`, `Point { x: 0.0, .. }` |
| constant (uppercase name) | `MAX_ROWS` |
| or | `A \| B` (both sides bind the same names with the same types) |
| guard (match arms only) | `Some(x) if x > 3 => ...` |

- `match` must be exhaustive (`E0320`). An unreachable arm is a warning.
- `if let Some(x) = e { ... } else { ... }`; `while let Some(x) = stack.pop() { ... }`.
- `let Some(x) = e else { return }` — the `else` block must diverge (`E0321`).
  This form needs a refutable-looking pattern. When the pattern is a plain name, `_`, or a
  tuple of those, a trailing `else` belongs to the initialiser instead (the default of §8):
  `let n = parse(s) else 0`.
- `let` with a pattern that can fail and no `else` is `E0322`.

---

## 6. Ownership

Every value has exactly one owner. When the owner goes out of scope the value is destroyed,
deterministically, in reverse order of declaration. There is no garbage collector and no
reference counting of ordinary data. A temporary (a value that was never given to a variable,
field or collection, such as an unused result) is destroyed no later than the end of the
enclosing block. Destruction happens on every way out of a scope: falling off its end,
`break`, `continue`, `return`.

### Copy and move

- `Copy` types: all integers, floats, `bool`, `char`, `()`, tuples of `Copy` types, and
  structs/enums that say `deriving Copy` (all their fields must be `Copy`, else `E0408`).
- Everything else (`str`, `List`, `Map`, `Set`, `Box`, function values, other structs and
  enums) is a **move** type.
- Function values: the type `fn(..) -> R` does not say whether a value has captures, so it
  is a move type and never satisfies a `Copy` bound. A non-capturing value owns nothing,
  though: a `let` variable bound directly to a named function (`let f = double`), or to
  another such variable, may be used as a value any number of times.
- Using a move-type variable *as a value* moves it: `let b = a`, passing it to an `own`
  parameter, returning it, putting it in a struct/collection, capturing it in an owned closure.
  After a move the variable is dead; using it is `E0401`. Assigning to a `var` revives it.
  The value of a block-like expression (a block, `if`, `match`, `loop` with `break value`)
  is owned by whoever uses the expression, so a variable that is the result of a branch is
  moved: `let c = if flag { a } else { b }` moves `a` or `b` (both count as maybe moved).
  `m[k] = v` on a map moves both `k` and `v` into the map.
- A variable moved on some paths and not others is "maybe moved"; using it is `E0401`.
  Moving a variable declared outside a loop inside the loop body is `E0401` unless every
  path reassigns it before the next iteration.
- `x.clone()` makes a deep copy. It is built in for every type except tasks and closures.

### Parameter modes

| Declaration | Call site | Meaning |
|---|---|---|
| `x: T` | `f(e)` | **read.** The callee may read `x`, not modify or move it (`E0402`, `E0403`). If `e` is a place, nothing is copied. |
| `inout x: T` | `f(&place)` | **exclusive.** The callee may read, modify and replace `x`. The argument must be a mutable place marked with `&` (`E0404` if the `&` is missing or the place is immutable). |
| `own x: T` | `f(e)` | **take.** The callee owns `x`. A move-type place argument is moved. |

Method receivers are `self` (read), `inout self`, or `own self`. Calling an `inout self`
method needs a mutable place receiver; no `&` is written (`xs.push(1)`).

A **place** is a variable, a field of a place (`p.x`), an index of a place (`xs[i]`, `m[k]`),
or the contents of a box (`*b`).

Rules:

1. **Returns are owned.** A function cannot return a borrow. There is no syntax for it.
2. **No moving out of a borrow or an element.** Moving a move-type value out of a read
   parameter, an `inout` parameter, a loop variable, out of `xs[i]`/`m[k]`, or out of a field
   is `E0403`. Use `.clone()`,
   `xs.remove(i)`, `xs.pop()`, destructuring (`let Point { name, .. } = p` consumes `p`),
   `swap(&a, &b)` or `replace(&place, new) -> old`.
   Two things are not "moving out of a place": a field of a *temporary* may be taken
   (`make_point().name`; the rest of the temporary is destroyed), and `*b` used as a value,
   where `b` is an owned box variable, takes the contents and consumes `b` (`insert(*left, v)`).
3. **Exclusivity.** Within one call, an `&place` argument (or an `inout self` receiver) must
   not overlap any other argument that is passed by reference (`E0410`). Two places overlap
   if one is a prefix of the other; `a[i]` and `a[j]` always count as overlapping;
   distinct fields `p.x`/`p.y` do not overlap. `Copy` arguments are evaluated to values
   first and never conflict: `xs.push(xs.len())` is fine.
   A move-type place passed to a read parameter (or used as an operand of an operator such
   as `+` or `==`) is borrowed until the call is made: a *later* operand of the same call may
   not modify or move it (`E0410`), as in `count(s, { s.push("x"); 1 })`. Every place passed
   by reference must still be alive when the call is made (`E0401` if a later operand moved it).
4. **Lexical borrows freeze their source.**
   - `for x in xs { ... }` — `xs` is read-only inside the body (`E0411` on mutation or on
     moving `xs`); `x` borrows each element (moving it is `E0403`), also when `xs` is a
     temporary, which lives as long as the loop.
   - `for x in &xs { ... }` — `x` is a mutable element; `xs` itself is inaccessible in the body (`E0411`).
   - `match place { ... }` / `if let P = place` — see below.
5. **Match modes.** When the scrutinee is a place:
   - *borrowing match* (default): move-type bindings borrow from the scrutinee, which is
     read-only inside the arm (`E0411`). An arm whose bindings are all `Copy` borrows nothing
     and may modify the scrutinee: `match c.last { Some(n) => { c.last = Some(n + 1) }, .. }`.
   - *consuming match*: if any arm moves a move-type binding (returns it, stores it, passes
     it to `own`), the whole match consumes the scrutinee, which must be an owned movable
     variable (else `E0403`). The scrutinee is dead afterwards. What the patterns do not
     bind is destroyed.
   - *mutable match*: `match &place { Some(v) => v += 1, None => {} }` — bindings are mutable
     borrows; the scrutinee is inaccessible inside the arms.
   When the scrutinee is not a place (a call result, a literal), bindings own their parts.
   A tuple literal as scrutinee is matched element by element: `match (a, b) { .. }`
   borrows the places `a` and `b` like a borrowing match (and moves them into the tuple
   only if an arm moves a binding).
   `if let` and `while let` follow the same rules as a one-armed `match` (a consuming
   `while let` needs the scrutinee assigned again before the next iteration, like any move in
   a loop). In a guard, bindings are only borrowed and the scrutinee may not be modified.
   `let` destructuring of a place consumes it when the pattern binds a move-type part
   (`E0403` if the place is not an owned variable); a pattern that binds only `Copy` parts
   copies them and leaves the place usable.
6. **Closures** (§10): a closure passed directly to a non-escaping parameter borrows what it
   uses. A closure that is stored, returned, or passed to an `own` parameter takes its
   captures by move (by copy for `Copy` types) and holds no borrows. The exception is a
   *local closure*, bound by `let` and only ever called or lent to a call: it cannot outlive
   the variables around it, so it borrows those that could not be moved (§10).
7. **`defer expr`** runs `expr` when the enclosing block exits by any path (fallthrough,
   `return`, `break`, `continue`, `?`, `raise`), in reverse order of registration, before
   the block's own values are destroyed. Panics abort the process and do not run defers.
   It calls the handlers (§9) that are in scope where the `defer` is written.
   A deferred expression only borrows: it may not move a variable declared outside it
   (`E0403`), and a variable it uses may not be moved before the block ends (`E0401`).

`Box<T>`: `Box.new(v)`; `*b` is the place of the contents; field access and method calls
auto-dereference. Boxes are move types. `*b` as a value takes the contents out of an owned
box (rule 2).

Helpers in the prelude: `swap(&a, &b)`, `replace(&place, v) -> T`, `take(&place) -> T`
(for `T: Default`, leaves the default behind).

---

## 7. Traits

```ichor
trait Shape {
    fn area(self) -> f64
    fn describe(self) -> str { "shape with area {self.area()}" }   // default method
}

impl Shape for Circle {
    fn area(self) -> f64 { 3.14159 * self.r * self.r }
}

fn total<T: Shape>(xs: List<T>) -> f64 { xs.fold(0.0, (acc, s) => acc + s.area()) }
```

- Traits may have methods (with any receiver mode), static functions (no `self`), default
  bodies, generic methods (`fn map<U>(self, f: fn(Self.Item) -> U) -> List<U>`), and
  associated types (`type Item`), referred to as `Self.Item` or `T.Item`.
- `Self` is the implementing type. Dispatch is static (monomorphised).
- Coherence: an `impl Trait for Type` must be in the module that declares the trait or the
  type (`E0603`). At most one impl per (trait, type) (`E0604`).
- Missing or mistyped methods in an impl: `E0601`. Calling a trait method on a type that does
  not implement the trait, or failing a bound: `E0602`.
- A trait method may declare an error set and a `uses` clause like any function. An impl's
  method must declare the same interfaces in `uses`, in the same order, and the same error
  set (`E0601`): generic code calls the method knowing only the trait's declaration.
- A trait method can be called with method syntax on any type that has an impl; the trait
  itself need not be imported. If two traits give the type a method of the same name, the
  call is ambiguous (`E0204`). A static trait function is called through the type:
  `T.make()`, `Point.origin()`.
- An impl may be generic: `impl<T: Show> Label for Wrapper<T>`. Two impls of one trait whose
  target types can overlap are rejected (`E0604`), as is a hand-written impl of a trait the
  type also derives.
- Not in v1 (rejected with `E0999`): generic traits (`trait Into<T>`), supertraits, default
  associated types, hand-written impls of `Copy` and `Arbitrary`, generic type aliases
  (`type Table<T> = ..`).

### Built-in traits

| Trait | Methods | Used by | Derivable |
|---|---|---|---|
| `Eq` | `eq(self, other: Self) -> bool` | `==`, `!=` | yes |
| `Ord` | `cmp(self, other: Self) -> Ordering` | `< <= > >=`, `sort`, `min`, `max` | yes (field order) |
| `Hash` | `hash(self, inout h: Hasher)` | `Map`, `Set` keys | yes |
| `Show` | `show(self) -> str` | interpolation, `println`, `assert` output | yes |
| `Copy` | marker | implicit copies | yes |
| `Default` | `default() -> Self` | `take`, `T.default()` | yes |
| `Add Sub Mul Div Rem` | `add(self, rhs: Self) -> Self` etc. | `+ - * / %` | no |
| `Neg` | `neg(self) -> Self` | unary `-` | no |
| `Iterator` | `type Item`; `next(inout self) -> Self.Item?` | `for` | no |
| `Arbitrary` | (compiler-provided) | `prop` | yes |

`deriving A, B` follows the closing `}` of a struct or enum. `deriving Json` belongs to `std.json` (§12). Every field must have the derived
trait (`E0602`; `E0408` for `Copy`). On a generic type the derive is conditional: a field
whose type is a generic parameter is assumed to have the trait, and an instance has the trait
only when its type arguments do (`Pair<i64, str>` is `Eq` but not `Copy`). The derived
`Default` of an enum is its first variant, with default fields; an instance of a generic enum
is `Default` when the type arguments that the first variant's fields mention are (so
`Option<T>` is `Default` for every `T`). Built-in types have these
traits structurally: tuples, `List`, `Option`, `Result` and `Box` have each of `Eq`, `Ord`,
`Hash`, `Show` when their contents do; `Map` and `Set` have `Eq` (order-insensitive), `Hash`
and `Show`, not `Ord`; `Default` is `0`, `0.0`, `false`, `'\0'`, `""`, an empty collection,
`None`, or a box of the default. `Hasher.new()` makes a hasher, `h.finish() -> u64` reads it.

Derived / built-in `Show` formats: integers in decimal; floats in the shortest form that
round-trips, always with a `.` or exponent (`1.0`, `0.1`, `1e21`), or `inf`, `-inf`, `NaN`; `true`/`false`; `str` and
`char` as themselves (no quotes, also inside containers); `()` as `()`;
`Some(3)`, `None`, `Ok(1)`, `Err(x)`; lists `[1, 2, 3]`; tuples `(1, a)`; maps `{k: v, k2: v2}`;
sets `{a, b}`; structs `Point { x: 1.0, y: 2.0 }`; enum variants `Circle(1.5)`,
`Rect { w: 1.0, h: 2.0 }`, `Empty`; `Box<T>` as its contents.

`dyn` trait objects (`Box<any Shape>`): **(stretch)**.

---

## 8. Errors

A function that can fail lists its error types after `!`:

```ichor
enum ParseError { Empty, BadDigit(char) } deriving Show
struct TooBig { limit: u64 } deriving Show

fn parse_digit(c: char) -> u64 ! ParseError {
    if c < '0' || c > '9' { raise BadDigit(c) }
    u64(u32(c) - u32('0'))
}

fn parse_small(s: str) -> u64 ! ParseError | TooBig {
    if s.is_empty() { raise Empty }
    var n: u64 = 0
    for c in s.chars() { n = n * 10 + parse_digit(c)? }
    if n > 100 { raise TooBig { limit: 100 } }
    n
}

fn show_or_zero(s: str) -> u64 {
    parse_small(s) catch {
        Empty => 0,
        BadDigit(c) => 0,
        e: TooBig => e.limit,
    }
}

fn lenient(s: str) -> u64 { parse_small(s) else 0 }
```

- `T ! E1 | E2` is a *fallible result*; it appears only as a function return type or inside
  a `fn` type. `fn f() ! E` returns `()` or fails. The error set is a set of nominal types
  (order and duplicates do not matter).
- `raise e` — `e`'s type must be in the enclosing function's error set (`E0501`). Type `Never`.
- `e?` — if `e` failed, return its error from the enclosing function; otherwise yield the
  value. Every error type of `e` must be in the enclosing function's set (`E0501`).
- A fallible call whose result is neither propagated nor handled is `E0502`. You may not
  bind a fallible result to a variable directly; handle it or convert it with `try`.
  `?`, `else`, `catch` and `try` apply to the call itself (a function call, a method call or
  an `Interface.method` call), not to a block or another expression around it. This also
  holds for the last expression of a fallible function: write `inner()?`, not `inner()`.
- `e else fallback` — the value of `e`, or `fallback` (evaluated lazily) if it failed.
  `fallback` may diverge (`else return`, `else { continue }`).
- `e catch { arms }` — arms match on the error value. An arm is either a pattern of one of
  the error types (`BadDigit(c)`, `TooBig { limit }`), or a typed binding `name: Type`, or `_`.
  A plain binding `name` is allowed when the set has exactly one type. Arms may have guards.
  Arms must cover the whole error set (`E0320`). Arm bodies may `raise` or `return`; an arm
  that yields a value yields one of the type of `e`'s value, like the fallback of `else`.
  `else` and `catch` are left-associative: `a() else b() else 0` handles `a()`, then the result
  (which must be an `Option` for the second `else`). To try one thing after another, write
  `a() else (b() else 0)`.
- `try e` — converts a fallible `T ! E` into a first-class `Result<T, E>` (the set must have
  exactly one type, else `E0503`). `?` also works on a `Result<T, E>` (propagates `Err`) and on
  an `Option<T>` inside a function returning an `Option` (propagates `None`).
  On a `Result<T, E>`, `E` must be in the enclosing function's error set (`E0501`); in a
  function without an error set that returns a `Result<U, E>`, `?` returns the `Err` instead.
  `?` on an `Option` anywhere else is `E0501`.
  `else` also works on `Option`: `map.get(k) else 0`.
- `fn main() ! E` is allowed. An error escaping `main` prints `error: {e.show()}` to stderr and
  exits with status 1 (error types reaching `main` must implement `Show`).
- In `test` and `prop` bodies `?` and `raise` are allowed for any error type; an error fails
  the test, and the failure shows `error: ` and the error's `Show` text (its type name if it
  has no `Show`). `?` on a `None` fails the test as well.
- Error types are struct and enum types (`E0301` otherwise). `T ! Never` is `T`.
- Closures infer their error set from their body; see §10.

**Panics** are for bugs, not errors: overflow, out-of-bounds index, missing `Map` key via
`m[k]`, division by zero, `panic("msg")`, failed `assert` outside tests, `unreachable()`.
A panic prints `panic: <message>` and the source location (`file:line`) to stderr and exits
with status **70**. Panics cannot be caught.
Recursion that needs more stack than the thread has is a panic too (`stack overflow`, reported
without a source line). This includes the built-in `clone`, `==`, `<`, `hash` and `show` of a value
nested very deeply (hundreds of thousands of levels). Destroying such a value is not recursive and works at any depth.

---

## 9. Capabilities

An `interface` describes a service. A function that calls it must say so with `uses`.

```ichor
interface Store {
    fn load(key: str) -> str ! NotFound
    fn save(key: str, value: str)
}

struct NotFound { key: str } deriving Show

fn bump(key: str) -> i64 uses Store {
    let n = i64.parse(Store.load(key) else "0") else 0
    Store.save(key, "{n + 1}")
    n + 1
}

struct MemStore { data: Map<str, str> }

impl Store for MemStore {
    fn load(self, key: str) -> str ! NotFound {
        self.data.get(key) else raise NotFound { key: key.clone() }
    }
    fn save(inout self, key: str, value: str) { self.data[key.clone()] = value.clone() }
}

test "bump counts up" {
    var store = MemStore { data: Map.new() }
    with Store = &store {
        assert bump("hits") == 1
        assert bump("hits") == 2
    }
    assert store.data["hits"] == "2"
}
```

- Interface methods have no receiver in the `interface`; each method in an
  `impl Interface for Type` adds a receiver (`self` or `inout self`). Apart from the receiver
  the signatures must agree (`E0601`): the same parameters and return type; the impl's method
  may declare fewer error types than the interface's, never more. Missing and extra methods are
  `E0601`; a second impl of the interface for the type is `E0604`.
- `Type` is a non-generic struct or enum. The impl must be in the module that declares the
  interface or the type (`E0603`). The impl's methods are reached only through the interface
  (`Interface.method(..)` under a `with`), they are not methods of the type.
- Calls are written `Interface.method(args)`.
- `uses A, B` goes after the return type and error set: `fn f() -> T ! E uses A, B`.
  An interface of another module may be named with its module: `uses A, store.Log`.
- **Checking (`E0510`):** calling `I.method` or any function that `uses I` is allowed only if
  the current function declares `uses I`, or the call is lexically inside `with I = ...`.
- `with I = expr { body }` — evaluates `expr` (its type must implement `I`, else `E0511`),
  keeps it alive for the block, and makes it the handler for `I` inside `body`. The `with`
  expression's value is the value of `body`.
- `with I = &place { body }` — borrows a mutable variable as the handler; `place` is
  inaccessible inside `body` (`E0411`) and usable again afterwards.
- Several at once: `with A = a, B = &b { ... }`. Each interface at most once (`E0202`), and
  two `&place` handlers of one `with` must not overlap (`E0410`).
- **Callbacks into a handler:** a method parameter of `fn` type may receive a closure that
  calls the same handler. While such a method runs, calling an `inout self` method of that
  handler panics. If the running method is itself `inout self`, calling any method of the
  handler panics (the closure may hold a mutable borrow of a part of it); if it is a `self`
  method, other `self` methods are fine.
- **Scoping is lexical.** A closure uses the handlers that were in scope where the closure was
  written. An impl method may itself declare `uses`; it sees the handlers in scope at the
  `with` that installed it (so `with Store = Logged { ... }` can wrap an outer `Store`).
  Every interface such an impl uses must therefore be available at the `with` (`E0510`);
  the other handlers of the same `with` do not count, they are installed together.
- Owned (escaping) closures may not use capabilities (`E0512`), because a handler must not
  outlive its `with` block. Task bodies in `group`/`gather`/`first` may (they are scoped).
  Handler calls from several tasks are serialised per handler.
  (So a callback given to a handler method must not wait for a task that calls the same handler:
  the two wait for each other forever.)
  The real `Console` writes the text of one call, line end included, without another task's output in between.
- Interfaces may not be generic in v1.

### Host capabilities

`main` implicitly `uses` every host interface; the runtime supplies real implementations.
`test`/`prop` bodies implicitly use only `Console` (captured by the test runner and shown for
failing tests). Everything else must be installed with `with`.

| Interface | Methods | Test doubles in `std` |
|---|---|---|
| `Console` | `print(s: str)`, `println(s: str)`, `eprintln(s: str)`, `read_line() -> str?` | `BufferConsole` |
| `Fs` | `read(path: str) -> str ! IoError`, `write(path: str, data: str) ! IoError`, `append(path, data) ! IoError`, `exists(path) -> bool`, `is_dir(path) -> bool`, `is_link(path) -> bool`, `remove(path) ! IoError`, `list(path) -> List<str> ! IoError` | `MemFs` |
| `Clock` | `now_ms() -> u64`, `sleep(ms: u64)` | `FakeClock` (sleep advances virtual time at once) |
| `Env` | `args() -> List<str>`, `get(name: str) -> str?` | `FakeEnv` |
| `Random` | `next_u64() -> u64` | `SeededRandom` |
| `Net` | `get(url: str) -> Response ! NetError`, `send(url: str, request: Request) -> Response ! NetError` | `FakeNet` |

The prelude functions `print`, `println`, `eprintln` are shorthands for the `Console` methods
(and so need `uses Console` outside `main` and tests). The shorthands accept any `Show` value
(`println(42)` prints its `Show` text); the `Console` methods themselves take a `str`. `dbg(x)` prints `[file:line] x = <show>`
to stderr, returns nothing, needs no capability, and is meant for debugging only.
`exit(code: i32) -> Never` needs `uses Env`.

The test doubles are in the prelude:

| Double | Made with | Extras |
|---|---|---|
| `BufferConsole` | `BufferConsole.new()`, `BufferConsole.with_input(lines: List<str>)` | `push_input(line)`, `output() -> str` (what `print`/`println` wrote), `errors() -> str` (what `eprintln` wrote); `read_line` yields the input lines in order, then `None` |
| `MemFs` | `MemFs.new()` | a flat map from path to contents; a missing file is an `IoError` with reason `no such file`; `list(dir)` yields the names under `dir/` (every path for `""`), in the order they were first written, and fails with `not a directory` if `dir` is a file; `is_dir(dir)` is true for `""` and when a file is below `dir/`; `is_link` is always false |
| `FakeClock` | `FakeClock.new()` (time 0), `FakeClock.at(ms)` | `advance(ms)` |
| `FakeEnv` | `FakeEnv.new()` (no arguments, no variables) | `set(name, value)`, `set_args(args: List<str>)` |
| `SeededRandom` | `SeededRandom.new(seed: u64)` | the same seed gives the same sequence |
| `FakeNet` | `FakeNet.new()` | see below |

The real `Fs` reads and writes UTF-8 text files; `IoError.reason` is the operating system's
message. `Fs.list` yields the names in a directory, sorted. `is_dir` follows symbolic links,
`is_link` looks at the path itself; both are false if there is nothing at the path or it cannot be examined. Reading a file that is not valid UTF-8 is
an `IoError`. In lines from `read_line`, program arguments, environment variables and names from
`Fs.list`, each byte that is not part of valid UTF-8 is replaced by U+FFFD.

### `Net`

A program goes online only through `Net`: one HTTP request, one response. There are no servers and
no raw sockets. Compiling, checking and auditing a program never goes online.

```ichor
struct Request {
    method: str,                    // "GET", "POST", ..
    headers: List<(str, str)>,
    body: str,
    timeout_ms: u64,                // 30_000 unless set
}
struct Response { status: i64, headers: List<(str, str)>, body: str }
struct NetError { url: str, reason: str }
```

All three derive `Show` and `Eq`.

| Function | Result |
|---|---|
| `Request.new(method, body)` | a request without headers |
| `Request.get()`, `Request.post(body)` | the same for `GET` (no body) and `POST` |
| `with_header(own self, name, value) -> Request` | adds a header |
| `with_timeout(own self, ms) -> Request` | sets the time limit |
| `Response.new(status, body)` | a response without headers, for tests |
| `ok(self) -> bool` | is the status 200 to 299? |
| `header(self, name) -> str?` | the first header of that name, in any letter case |

- `Net.get(url)` is `Net.send(url, Request.get())`.
- **A response of any status is a `Response`**, 404 and 500 included. `NetError` means that there is
  no usable response: no connection, no valid certificate, no answer in time, a broken request.
- The address starts with `http://` or `https://`, has no spaces, and percent-encodes everything
  that is not ASCII (`std.url`, §12). Anything else is a `NetError`; no other scheme works, `file:` included.
- **HTTPS** checks the server's certificate and name against the system's list of authorities, or
  the file named by `SSL_CERT_FILE`. It cannot be switched off, and a failure is a `NetError`, never
  a second try over HTTP.
- **Redirects are not followed.** The program gets the 3xx response and its `location` header. So
  a request, with the secrets in it, goes to the address in the source and nowhere else.
- **Every request has a time limit** for the whole exchange. A limit of 0 is a `NetError`; one above
  2^31 - 1 counts as that. When a task is cancelled (§11), its request ends with a `NetError` whose reason is
  `cancelled`.
- The method is up to 20 capital letters, not `CONNECT`. A header name consists of letters, digits
  and ``!#$%&'*+-.^_`|~``; a header value has no line breaks or NUL bytes. `Content-Length` and
  `Transfer-Encoding` cannot be given. A request that breaks these rules is a `NetError` and is not sent.
  `User-Agent` is `ichor` unless given; no `Content-Type` is added.
- The names of response headers are in lower case. The body must be valid UTF-8, and body and headers together
  at most 64 MiB; otherwise it is a `NetError`.
- Requests go through the proxy named by `http_proxy`, `https_proxy`, `all_proxy` and `no_proxy`, if set.
- Requests are made by the system's `libcurl`, which is loaded when a program makes its first one. A
  program that makes none does not need it. If it is missing, the first request is a `NetError` that says so.

`FakeNet` answers from memory. An address without a prepared answer is a `NetError` with the reason
`no answer prepared`.

| Method | Effect |
|---|---|
| `answer(url, status: i64, body)` | the response for `url`, whatever the request; a later answer replaces an earlier one |
| `answer_with(url, own response: Response)` | the same, with headers |
| `fail(url, reason)` | requests to `url` are a `NetError` |
| `sent() -> List<(str, Request)>` | every address and request so far, in order |

---

## 10. Closures and function values

```ichor
let add = (a: i64, b: i64) => a + b      // parameter types needed when not inferable
xs.map(x => x * 2)
xs.each(x => { total += x })             // may mutate captured `var`s (non-escaping)
fn apply(f: fn(i64) -> i64, x: i64) -> i64 { f(x) }
fn make_adder(n: i64) -> fn(i64) -> i64 { x => x + n }
```

- Syntax: `x => expr`, `(a, b) => expr`, `() => expr`, with optional types `(a: T) => expr`.
  The body is an expression (often a block).
- A named function can be used as a value: `xs.map(double)`.
- **Non-escaping:** a parameter of type `fn(..) -> R` (no `own`) can only be called or passed
  on to another non-escaping parameter. A closure literal passed to it borrows its captures
  (mutably if it assigns to them). The captured variables that are mutated may not be passed
  as another argument of the same call (`E0410`).
- **Escaping:** a closure literal that is bound with `let`/`var`, stored in a field, returned,
  or passed to an `own f: fn(..)` parameter takes its captures by move/copy. It may modify
  its own captured copies. Storing a non-escaping parameter is `E0420`.
- **Ownership of captures (§6):** an escaping closure moves each captured variable of a move
  type into itself where the literal is written: the variable is dead afterwards (`E0401`),
  and a variable that is only borrowed (a read or `inout` parameter, a loop variable) cannot
  be captured this way (`E0403`; capture a `.clone()`), unless the closure is local. The closure owns those values and
  destroys them when it is destroyed. A closure can be called more than once, so its body
  may read and (escaping, or mutably borrowing) modify a captured variable but never move it
  out (`E0403`). A function value with captures is a move type like any other: `let g = f`
  moves `f`.
- **Local closures:** in `let f = (..) => ..`, if every use of `f` is a call of it or passes it
  to a non-escaping parameter, `f` cannot leave the block it is written in. It then borrows each
  captured read parameter, loop variable and borrowed pattern binding instead of moving it, a
  non-escaping `fn` parameter included. Nothing can modify or move these while they are in
  scope, so no further rule is needed. Everything else is as for any escaping closure: `Copy`
  values are copied, owned variables are moved in, an `inout` parameter or a binding of
  `match &place` is `E0403`, and capabilities are `E0512`. A use of `f` that could keep it (returning,
  storing or rebinding it, an `own` or generic parameter, capture by an escaping closure) makes
  it an ordinary escaping closure.
- **Borrowed for the call:** a call of a function value borrows the value until it returns,
  so no argument may move, replace or modify it (`E0410`). What a non-escaping closure
  borrows may not be moved by a later argument of the same call (`E0401`).
- **No re-entry while mutating:** an escaping closure that modifies a captured value which
  owns memory panics if it is called again while it is running (possible only by handing a
  value that holds the closure to the closure itself).
- **Effects of non-escaping closures are charged to the enclosing function:** inside a closure
  literal passed to a non-escaping parameter, capabilities are checked against the enclosing
  function, so `xs.each(x => println(x))` works in any function that `uses Console`.
- **Errors:** a `fn` type may declare errors: `fn(str) -> i64 ! ParseError`. A generic error
  parameter lets failures flow through: `fn map<U, E>(self, f: fn(T) -> U ! E) -> List<U> ! E`.
  When the closure cannot fail, `E` is `Never` and `T ! Never` is just `T`.
  Inside a closure literal, `?` and `raise` refer to the closure's own error set.
- A closure's error set is the one of the `fn` type it is written for; a `fn` type without
  `!` cannot fail (`E0501`). Where that type names a generic error parameter, or there is no
  `fn` type to fit, the set is inferred from the body. A generic parameter that appears only
  in error sets is an *error parameter*: at a call it is the union of what all the arguments
  can fail with, and it may be left out of explicit generic arguments. Inside the generic
  function its errors can only be propagated, or handled by `_` or `else` (not named in
  `catch`, not converted with `try`).
- A named function fits a `fn` type whose error set is larger than its own. A function
  *value* (a variable, parameter or field) has exactly its type's set; wrap it in a closure
  to widen it.
- `uses C` may be written in the type of a non-`own` parameter only (`E0512` elsewhere). It
  names what a function passed there is expected to use; it does not change which handlers
  run, since scoping is lexical, and calling the parameter needs no capability.
- The prelude's eager closure-taking methods (`List` `map filter fold each any all find count
  sort_by`, `Map.update`, `Option.map`, `Iterator.fold`) have an error parameter. The lazy adapters
  `Iterator.map` and `filter` do not: their closures cannot fail.
- `return` inside a closure returns from the closure. `break` and `continue` cannot reach a
  loop outside the closure (`E0305`).
- A function value held in a field is called with the field access in parentheses:
  `(self.f)(x)`; `self.f(x)` is always a method call.
- A closure literal passed where the parameter type is a bare generic `T` (not a `fn` type)
  is escaping. Function values are not `Copy` and have no `clone`, `Eq` or `Show`.
- An escaping closure, and a named function used as a value in an escaping position, may not
  use capabilities (`E0512`): its type has nowhere to record them.
- Methods and built-in functions are not values in v1; wrap them in a closure
  (`x => x.len()`); using one as a value is `E0999`.

---

## 11. Tests, properties, concurrency

### Tests

```ichor
test "area of a rectangle" {
    assert area(Rect { w: 2.0, h: 3.0 }) == 6.0
    assert parse_small("7")? == 7, "seven parses"
}
```

- `test "name" { body }` at module top level. Tests are compiled only by `ichor test`.
- `assert cond` / `assert cond, "message"`. In a test, a failed assert fails that test and the
  runner continues with the next. When `cond` is a comparison `a OP b` whose operands implement
  `Show`, the failure message shows both values. Outside tests a failed assert panics.
- A panic inside a test fails that test (the runner survives it). Each test runs in a process of
  its own.
- Runner output: one line per test, `ok   <name>` or `FAIL <name>` (followed by indented
  detail lines for a failure), then a final summary line exactly of the form
  `tests: N passed, M failed`. Exit status is 0 if nothing failed, else 1.

### Property tests

```ichor
prop "reversing twice is the identity" (xs: List<i64>) {
    var ys = xs.clone()
    ys.reverse(); ys.reverse()
    assert ys == xs
}

prop "split then join round-trips" (n: u64 in 0..=500, s: str) { ... }
```

- Each parameter is generated from its type via `Arbitrary` (built in for all numeric types,
  `bool`, `char`, `str`, tuples, `List`, `Map`, `Set`, `Option`, `Result`, `Box`; derivable for
  structs and enums). The type must also implement `Show`, to print a counterexample (`E0602`).
  A type without `Arbitrary`, or without any finite value (`struct S { next: Box<S> }`), is
  `E0701`.
- A derived generator for an enum numbers first the variants that do not contain the type
  itself, in declaration order, then the recursive ones; failing cases shrink toward the
  first. Recursive values always terminate.
- `name: T in a..b` / `a..=b` restricts an integer parameter (`E0701` for another type). The
  bounds are expressions of type `T` that cannot mention the parameters; an empty range fails
  the property.
- `assume(cond)` discards the current case when `cond` is false. It may appear only directly
  in the body of a `prop`, not in a closure or another function (`E0701`), nor in a `defer`.
- The runner tries 100 cases by default (`--cases N`), with a seed derived from the property
  name unless `--seed N` is given. A property that discards more than 10 cases for each case
  it was asked to run gives up, which is a failure.
- A failed `assert`, a panic or an error escaping the body fails the case. The runner then
  **shrinks** it to a smaller counterexample. Shrinking finds a local minimum, not
  necessarily the smallest input there is.
- A property counts as one test. A failing one prints, after its `FAIL <name>` line:

  ```
      property failed after 2 passing cases (shrunk in 19 steps)
        xs = [1, 0]
      assertion failed: ys == xs
        left:  [0, 1]
        right: [1, 0]
        at shop.ic:14
      seed: 9362778263384726131 (replay with `--seed 9362778263384726131`)
  ```

  One `name = value` line per parameter (the `Show` text, with `str` and `char` values quoted
  and escaped), then what failed (`assertion failed:`, `panic:` or `error:`), then the seed
  (with `--cases N` if one was given: a replay needs the same number of cases). Console
  output of the minimal case follows under `output:`. A property that gave up prints
  ``gave up: `assume` discarded D cases while only P passed`` and the seed.

### Structured concurrency

```ichor
group {
    spawn worker(1, results)
    spawn { let x = crunch(); results.send(x) else {} }
}                                              // returns when every spawned task is done

let (a, b) = gather { fetch(url1), fetch(url2) }    // run all; tuple of results
let winner = first { mirror_a(), mirror_b() }       // first to finish; the rest are cancelled
```

- Tasks are OS threads. A task never outlives the `group`/`gather`/`first` that started it.
- `spawn expr` is allowed only lexically inside a `group` block (`E0520`).
- Task bodies capture `Copy` variables by copy and other variables by **read borrow**; all
  variables captured by borrow are read-only for the whole block (`E0411`). A task body may
  not mutate captured variables (`E0421`). Tasks exchange data through `Channel<T>`,
  `Mutex<T>` and `Atomic` values.
- `gather { e1, e2, ... }` evaluates each expression in its own task and yields a tuple.
  If the expressions are fallible, the `gather` expression is fallible with the union of
  their error sets; on the first failure the others are cancelled, all are awaited, and that
  error is the result.
- `first { e1, e2, ... }` — all expressions have the same type. Yields the first result;
  cancels and awaits the others.
- A task borrows storage that must last as long as its `group`: a move-type variable it
  captures is declared outside the group or directly in the group block, or is a loop or match
  binding that borrows from such a variable (which is then frozen too). Anything declared deeper
  is `E0411`. A `group` has the value of its block.
- A task may not capture a value that holds a function value (`E0421`): calling one can change
  what it captured. Generic functions are checked with their type arguments.
- A task body cannot fail (`?` / `raise` in it is `E0501`); only an element of `gather` may be a
  fallible call. `spawn` may not appear in a `defer`, a closure or a task body (`E0520`).
- Leaving a `group` block waits for its tasks; leaving it with an error (`?`, `raise`) cancels
  them first. A panic in any task ends the program (in `ichor test`, the test). In a `prop`, such
  a panic is reported without shrinking or a seed, as is any failure while tasks of the property
  are still running, and a stack overflow.
- **Cancellation is cooperative.** `cancelled() -> bool` reports whether the current task was
  cancelled. `Clock.sleep` returns early when cancelled. Blocking `Channel` operations
  raise `Closed` when cancelled.
- `Channel<T>`: `Channel.new(capacity: u64)` (0 = unbounded); `send(self, own v: T) ! Closed`;
  `recv(self) -> T ! Closed`; `try_recv(self) -> T?`; `close(self)`. `clone()` gives another
  handle to the same channel. `for x in ch` receives until closed.
  Handles are counted: the channel and what is left in it are destroyed with the last handle. A
  channel that holds a handle to itself (sent directly, or inside a value or a closure) is
  therefore never destroyed: its memory leaks, which is safe. Receive the value to break the cycle.
- `Mutex<T>`: `Mutex.new(own v: T)`; `m.lock(f: fn(inout T) -> R) -> R`. The closure
  passed to `lock` cannot fail (E0501): return a `Result` or an `Option` from it instead.
- `for x in ch` holds a handle of its own, so `ch` is not frozen. `clone()` of a `Mutex<T>` or
  `Atomic` (or of a value holding one) makes a new, independent cell. None of the three has
  `Eq`, `Show`, `Ord`, `Hash` or `Default`.
- `Atomic`: `Atomic.new(v: i64)`, `load()`, `store(v)`, `add(v) -> i64` (returns the new value).

---

## 12. Standard library (v1 surface)

**Prelude** (always in scope): `Option Some None`, `Result Ok Err`, `Ordering Less Equal Greater`,
`List Map Set Box`, `Channel Mutex Atomic`, the built-in traits (§7), the host interfaces (§9),
`print println eprintln dbg`, `panic(msg: str) -> Never`, `unreachable() -> Never`,
`assume`, `swap replace take`, `min(a, b)`, `max(a, b)`, `cancelled`, `exit`,
`ParseError`, `IoError`, `NetError`, `Request`, `Response`, `Closed`.

`IoError { path: str, reason: str }` and `ParseError { text: str }` derive `Show` and `Eq`.
`Closed` is a unit struct.

**Numbers:** `abs`, `pow(exp)`, `min`, `max`, `clamp(lo, hi)`, `show()`; floats add `sqrt floor
ceil round trunc sin cos tan ln exp is_nan`. `T.parse(s: str) -> T ! ParseError`:
the whole text must be the number, with no spaces, `_` or radix prefix. Integers are an
optional `+`/`-` and decimal digits, and must fit `T`; floats are decimal with an optional
fraction and exponent; digits may be missing on one side of the `.` (`inf` and `nan` are not
accepted). The error carries the text.
`std.math`: `PI`, `E` (the only `std.*` module in v1).

**`str`** (byte-indexed, always valid UTF-8): `len() -> u64` (bytes), `is_empty()`,
`chars() -> List<char>`, `bytes() -> List<u8>`, `byte(i) -> u8`, `contains(s)`,
`starts_with(s)`, `ends_with(s)`, `find(s) -> u64?`, `split(sep) -> List<str>`,
`lines() -> List<str>`, `trim()`, `to_upper()`, `to_lower()`, `replace(from, to) -> str`,
`slice(a, b) -> str` (panics off a char boundary), `repeat(n)`, `push(inout self, s: str)`,
`push_char(inout self, c: char)`, `clear()`, `str.from_chars(cs: List<char>) -> str`,
`str.from_utf8(bs: List<u8>) -> str ! ParseError` (the error's text is `invalid UTF-8`). `+` concatenates. `==`, `<` compare bytes.
`split` yields one more piece than there are separators (`"".split(",")` is one empty string);
an empty separator splits into characters. `lines` accepts `\n` and `\r\n`; a final newline
does not add an empty line. `to_upper` and `to_lower` change ASCII letters only.

**`List<T>`:** `List.new()`, `List.with_capacity(n)`, `List.filled(n, v)`, `len()`, `is_empty()`,
`push(own v)`, `pop() -> T?`, `insert(i, own v)`, `remove(i) -> T`, `clear()`, `truncate(n)`,
`get(i) -> T?` (clone), `first() -> T?`, `last() -> T?`, `xs[i]` (place; panics out of range),
`contains(v)`, `index_of(v) -> u64?`, `reverse()`, `sort()` (`T: Ord`),
`sort_by(f: fn(T, T) -> Ordering)`, `swap(i, j)`, `extend(own other)`, `slice(a, b) -> List<T>`,
`map`, `filter`, `fold(init, f)`, `each`, `any`, `all`, `find(f) -> T?`, `count(f)`,
`enumerate()` (in `for`), `join(sep) -> str` (`List<str>`), `sum()` (numeric), `into_iter()`.

**`Map<K, V>`:** `Map.new()`, `len()`, `is_empty()`, `insert(own k, own v) -> V?`,
`get(k) -> V?` (clone), `has(k)`, `remove(k) -> V?`, `clear()`, `keys() -> List<K>`,
`values() -> List<V>`, `update(k, own default: V, f: fn(inout V))`, `m[k]` (read: panics if missing; assignment `m[k] = v` inserts or
overwrites; `m[k] += 1` requires the key to exist). `update` is "insert or modify" with a single
lookup: if `k` is missing it is inserted (a copy of it) with `default`, and then in either case
`f` modifies the value in place: `counts.update(word, 0, n => { n += 1 })`,
`groups.update(key, [], xs => xs.push(v))`. `f` may fail (`update` then fails the same way, and
the entry keeps what it holds at that point); it cannot use the map itself (`E0410`). Hashing is SipHash with a per-process
random seed. Iteration order is insertion order (removal preserves the order of the rest).

**`Set<T>`:** `Set.new()`, `insert(own v) -> bool`, `has(v)`, `remove(v) -> bool`, `len()`,
`is_empty()`, `clear()`, `for x in set`.

**`Option<T>`:** `is_some()`, `is_none()`, `unwrap()` (panics on `None`), `unwrap_or(d)`,
`map(f)`. **`Result<T, E>`:** `is_ok()`, `is_err()`, `unwrap()`.

**Iterators:** ranges and `into_iter()` values implement `Iterator`; adapters `map`, `filter`,
`take`, `skip`, `zip`, `enumerate`, `collect() -> List<Item>`, `fold`, `count` are provided
for owning iterators. (Borrowing traversal of collections is done with `for` and the eager
`List` methods above; iterators own what they yield.) A range expression used as a value is a
`Range<T>` over an integer type `T` (char ranges are for `for` and patterns only). The other
iterator types have no names: pass them to a generic function (`<I: Iterator>`) or `collect`. The lazy
adapters (`map`, `filter`) take their closure with `own`, so it is escaping (§10); `fold` and
the eager `List` methods borrow theirs.

**`std.json`:** `import std.json` provides a `Json` value type, a parser and an encoder.

```ichor
enum Json {
    Null,
    Bool(bool),
    Int(i64),                       // a whole number
    Big(u64),                       // a whole number above `i64.MAX`
    Number(f64),                    // every other number
    Str(str),
    Array(List<Json>),
    Object(Map<str, Json>),
} deriving Eq, Show, Default        // `Json.default()` is `Null`
```

- `Json.parse(text: str) -> Json ! JsonError` parses one JSON document. `v.encode() -> str`
  writes it back in compact form (no extra whitespace). `v.get(key: str) -> Json?` returns a
  clone of the value of an object member (`None` for the other variants and missing keys).
- `JsonError` is an enum whose variants all carry a 1-based `line` and `column` (the column
  counts characters, not bytes): `UnexpectedEnd`, `UnexpectedChar { found: char }`,
  `BadEscape { found: char }`, `BadUnicode`, `BadNumber`, `NumberTooLarge`,
  `TooDeep { limit: u64 }`, `TrailingText`.
- `parse` accepts exactly the JSON grammar: whitespace is space, tab, CR and LF; a string may
  not contain raw control characters; the escapes are `\" \\ \/ \b \f \n \r \t \uXXXX`, and
  `\uXXXX` must be a Unicode scalar value (a high surrogate must be followed by a `\uYYYY` low
  surrogate; the pair combines). Numbers follow the JSON grammar (`-?(0|[1-9][0-9]*)` with an
  optional fraction and exponent). One without a fraction or exponent becomes an `Int`, or a
  `Big` when it is above `i64.MAX` and fits `u64`; both are exact. Every other number becomes a
  `Number`, the nearest `f64`: also an integer outside both ranges, which loses precision, and
  `-0`, because integers have no negative zero. A number too small becomes `0.0` or the nearest
  subnormal, and a number whose magnitude overflows `f64` is `NumberTooLarge`. A number literal
  longer than 400 characters is `BadNumber`. `Int(1)` and `Number(1.0)` are different values and
  are written differently, `1` and `1.0`.
- Nesting is limited to `MAX_DEPTH` (128) levels of arrays and objects; deeper input is
  `TooDeep`. A repeated object key keeps its first position and takes the last value.
- `encode` writes `null` for a `Number` that is NaN or infinite, because JSON has no such
  value; every other `Number` round-trips through `parse`, and so do `Int` and every `Big` above
  `i64.MAX`. Strings are quoted with the short
  escapes where they exist and `\u00XX` for other control characters; everything else,
  including non-ASCII text, is written as UTF-8. `encode` is recursive: a `Json` built by
  hand and nested more deeply than the stack allows panics, like any deeply nested value.

**`deriving Json`** gives a struct or enum a JSON form. The module needs an import of `std.json`
in any form (`E0201`).

```ichor
struct User { name: str, age: u8, nick: str? } deriving Json

let text = json.encode(user)                  // {"name":"Ada","age":36,"nick":null}
let user = json.decode<User>(text)?           // fails with a json.DecodeError
```

- It implements the trait `JsonType`: `to_json(self) -> Json` and the static function
  `from_json(value: Json) -> Self ! DecodeError`. The trait can also be implemented by hand
  (not as well as derived: `E0604`) and used as a bound.
- `json.encode<T: JsonType>(value: T) -> str` is `value.to_json().encode()`, and
  `json.decode<T: JsonType>(text: str) -> T ! DecodeError` parses and then calls `from_json`.
- Every field needs a JSON form (`E0602`), and so does an enum: at least one variant. On a generic
  type the derive holds for the type arguments that have a JSON form.

| Type | JSON |
|---|---|
| `bool`, `str` | the same; `char` is a string of one character |
| integers | a number without fraction or exponent; `1.0` is not accepted, nor a value that does not fit |
| `f64`, `f32` | a number; NaN and the infinities are written as `null`, which is not read back. A number for an `f32` is rounded to the nearest one |
| `T?` | `null` for `None`, otherwise the value: a `Some` whose contents are written as `null` reads back as `None` |
| `List<T>`, `Set<T>`, tuples of two or three | an array |
| `Map<str, T>` | an object; other key types have no JSON form |
| `Box<T>` | its contents |
| `Json` | itself |
| struct | an object with the fields in declaration order |
| enum variant `A` | `"A"` |
| `A(x)` | `{"A": x}` |
| `A(x, y)` | `{"A": [x, y]}` |
| `A { x: .. }` | `{"A": {"x": ..}}` |

- Reading a struct ignores members it does not know. A missing member reads like `null` if its
  type accepts that (`T?`, `Json`); otherwise it is an error.
- `DecodeError` is `NotJson(JsonError)` (from `decode` only) or `Mismatch { path: str, problem: str }`.
  It shows as `users[3].age: expected a whole number, found a string`. The path names fields and
  variants, `[i]` an element and `["key"]` a member of a `Map`; it is empty for the outermost value.
- `decode` reads what `encode` wrote and gives an equal value, except for the cases in the table
  (NaN, infinities, `Some` of something written as `null`) and values whose JSON is nested deeper
  than `MAX_DEPTH`.

**`std.url`:** `import std.url` provides `encode(text: str) -> str` for putting text into an address:
ASCII letters, digits and `-._~` stay, every other byte becomes `%XX`. `/`, `?` and `&` are encoded
too, so encode the parts, not the whole address.

---

## 13. Program entry and the CLI

- A program has one `fn main()` (or `fn main() ! E`) in its entry module.
- `ichor run FILE [-- ARGS]` — compile and run. `ichor build FILE [-o OUT] [--release]` —
  produce an executable (`--release` uses `-O3` with link-time optimisation; default is a fast debug build).
  `ichor check FILE` — type and ownership check only. `ichor test [FILE|DIR] [-k TEXT]
  [--seed N] [--cases N]` — run `test`/`prop` items (of every `.ic` file below a directory; `-k`
  selects the names that contain `TEXT`). `ichor emit-c FILE [--test]` — print generated C.
  `ichor audit FILE [--allow LIST]` — list every host capability (§9) that can be reached from
  `main`, with the place and the functions on the way; the list may contain accesses that never
  happen, but misses none. With `--allow Console,Fs.read` it prints nothing and succeeds if the
  program can reach nothing else, and otherwise lists the rest and exits with 1. For a file without a `main`
  it lists what any function of the file can reach.
  `ichor add ADDRESS [--rev TAG] [--allow LIST]` — use a package (§4) from the Git repository at `ADDRESS`
  (`https://`, `ssh://` or `file://`, without a password in it), at its highest version tag `v1.2.3` or `1.2.3`, else its
  current commit. `ichor add NAME [--rev TAG]` moves a package to its newest version or to `TAG`.
  `ichor add` alone downloads what `ichor.toml` and `ichor.lock` name. It checks the packages, runs none of their code,
  and lists what they reach beyond their permissions. It grants that in `ichor.toml` after a `y` or `yes`
  on standard input, or if `--allow` covers it, without a question. Otherwise it changes nothing and exits with 1.
  This is the only command of the compiler that goes online.
  `ichor run FILE --record REC` — run, and write every answer the host gives (`Console.read_line`,
  `Env`, `Fs`, `Net`, `Clock.now_ms`, the seed of `Random`, the key of `Hasher`) to `REC`. Of a request it keeps
  the method and the address, of a response everything. Once a task (§11) has started, it also keeps the order in which tasks
  use what they share: `spawn`, channels, `Mutex`, `Atomic`, handlers, `Random`, output, cancellation, and how the program ended.
  `ichor replay FILE REC` — run with those answers instead of the host: nothing outside the program
  is read or changed except standard output and standard error, and `Clock.sleep` returns at once.
  Tasks take turns in the recorded order, so standard output, standard error and exit status are those of the recorded run.
  The source may differ from the recorded one; if the program makes a different host call than the
  recording has next, or one more than it has, the replay stops with exit status 71. In a program with tasks the same holds
  for each of the operations above except output. Output that the recording does not have is printed at once, and output that
  the program no longer has is skipped. If no task can go on, the replay stops with exit status 71 as well.
  With `--trace` it then prints a trace on standard error: the calls of the program's functions and the answers of the host, in order, at most the
  last 200, or `N` with `--trace=N`. Each line starts with a step number, for a call that of the first step in it. A step is a statement, the last
  expression of a block, the body of a `match` or `catch` arm or of a closure, the condition of `if` or `while` (what `if let`, `while let`
  and `match` look at counts as one) and of a guard, each round of a `for` and the one that ends it, and a `defer` when it runs. An `if`,
  `match`, loop, block or `group` is no step of its own, its parts are, and `a else b` counts like a `match`. The closing brace of a `group` is a step, which waits for its tasks. Steps count from 1. The prelude and `std` have none, and their functions are not in the
  trace. The last line says how the program ended. Output, messages and exit status stay as without `--trace`, but
  a stack overflow can come at another depth. Each task counts its own steps. If the program started tasks, the trace is that of the task that
  ended it, and before it there is a line for each other task that had not ended (at most 20): its step at its last recorded operation, the function and the line.
  `ichor replay FILE REC --step` runs the program the same way, then shows its last step and reads commands from standard input, until `quit`
  or the end of the input. The exit status is then 0. The commands are `back`, `next` (the step before or after in this function), `back in`, `next in`
  (in any function), `up`, `down` (to the caller, and to the function it called), `go N`, `last PLACE`, `show PLACE`, `where` (the calls), `output` (what the program had
  printed by then), `task` (a list of the tasks), `task N`, `help` and `quit`, also by their first letters. An empty line repeats the last one. For a step it shows the function, the line and the variables
  in scope, as they are before the step. `PLACE` is a variable, or a field, element or map value in it: `p.xs[3]`, `m["key"]`. The fields of an enum are those of
  the variant it has, and unnamed ones are `0`, `1`, as in a tuple: `shape.0`. `last PLACE` goes to the latest step before this one that changed the value of the place, in
  whatever function. It looks as far back as the call of the function that is shown, and says so if nothing changed since. A place that
  does not exist and a value that was moved away differ from every value. If the change was made while a call was being evaluated, the step is that of the function that was
  running, and what is stored after the call returned belongs to the step that made the call. No code of the
  program is called to print a value, so an `impl Show` has no effect. A variable that was moved from shows `<moved>`, and one that a function
  of the prelude or `std` is changing while it calls the program (as `sort_by` and `Map.update` do) shows `<in use>`. `--step` cannot be
  combined with `--trace` or `--release`. In a program with tasks the session starts in the task that ended it, and the commands are about the steps of one task.
  `task N` changes to another, at the step last visited there, or first at its last step that is offered. Tasks are numbered from 1 in the order they were
  started, and `main` is 0. The steps offered are all that happen in every replay: every step of the task that ended the program and of a task known to have ended, and of any other
  those up to its last recorded operation. While a task has tasks of its own running, a handler that it installed with `with` shows `<in use>`.
  `ichor build FILE --recordable` — an executable that records to `$ICHOR_RECORD` if that is set.
  `ichor explain CODE` — print what an error code means, with an example and the usual fix; exit
  status 1 if there is no such code.
  `ichor fix FILE [--write]`: show the changes to `FILE` that its errors suggest, and with `--write` make them:
  a name with one closest match corrected, a name of another language replaced by its only counterpart, a missing `()`,
  `deriving` or `import std.json` added. Tests are checked as well and `main` is optional. A change is made only if the
  program then has fewer errors and no new one, except errors that further changes remove. So a second run changes nothing. It
  changes no other file, nothing in a file with a syntax error, and never adds `.clone()`, `uses` or `deriving Copy`.
  Exit status 0 if no error is left, or none would be with `--write`; else 1.
  `ichor parse FILE` — print the syntax tree as JSON. `ichor lsp [FILE]` — a language
  server for editors: JSON-RPC (the Language Server Protocol) over standard input and
  output. Open documents are checked like `ichor check`, unsaved text included, and the
  server answers hover, go-to-definition and completion from the typed tree, and offers the changes of `ichor fix`
  as quick fixes, without checking the program after them; it keeps
  running on incomplete code and reports problems as diagnostics. `ichor --version`,
  `ichor help`.
  `run` and `test` accept `--release` too.
- Exit status: 0 on success; 1 for compile errors, failing tests, or an error escaping `main`;
  70 for a panic; 71 for a replay that does not match its recording; `exit(n)` exits with `n`. The compiler itself exits with 2 for a bad command
  line and 101 for an internal error; a program killed by signal `n` gives 128 + `n`.

### Diagnostics

Every compile error has a code. Format (one per error, on stderr):

```
error[E0401]: use of moved value `name`
  --> path/file.ic:12:9
   |
12 |     println(name)
   |             ^^^^ moved on line 11
```

| Code | Meaning |
|---|---|
| `E0101` | unexpected token / malformed syntax |
| `E0102` | unterminated string, char or block comment |
| `E0103` | invalid literal (bad digit, bad escape) |
| `E0105` | identifier breaks the case rule |
| `E0106` | expression, block, type or pattern nested too deeply for the compiler (more than 1000 levels) |
| `E0201` | unknown name (variable, function, type, module, variant, or `Type.member`); a missing field or method of a *value* is `E0305` |
| `E0202` | duplicate definition |
| `E0203` | import not found / import of private item; a source file that cannot be read or is not UTF-8 |
| `E0204` | ambiguous name |
| `E0205` | a package is not installed, was changed, or does not match `ichor.lock`; a mistake in `ichor.toml` or `ichor.lock` |
| `E0301` | type mismatch |
| `E0302` | assignment to an immutable binding or through a read borrow |
| `E0303` | wrong number of arguments or generic arguments |
| `E0304` | cannot infer type |
| `E0305` | not callable / no such field or method on a value of this type |
| `E0306` | missing or unknown field in struct literal |
| `E0307` | `break`/`continue` outside a loop, `return` type mismatch, or missing `main` |
| `E0310` | lossy conversion written as `T(x)` |
| `E0311` | literal out of range for its type |
| `E0320` | non-exhaustive `match`/`catch` |
| `E0321` | `let ... else` block does not diverge |
| `E0322` | refutable pattern in plain `let` |
| `E0330` | recursive type has infinite size |
| `E0331` | a generic function or type would need endlessly many instances |
| `E0401` | use of a moved (or maybe-moved) value; a move that a `defer` or the next loop iteration would use |
| `E0402` | mutation of a read-only parameter or frozen place |
| `E0403` | cannot move out of a borrow, element, or field |
| `E0404` | `inout` argument is not a mutable place marked `&` (or `&` used on a non-`inout` parameter) |
| `E0408` | `deriving Copy` on a type with non-`Copy` fields |
| `E0410` | overlapping exclusive access in one call (also: an operand modifies or moves a place that an earlier operand of the same call borrows) |
| `E0411` | access to a place frozen by a `for`, `match`, `with` or task block |
| `E0420` | non-escaping closure escapes |
| `E0421` | task body mutates a captured variable |
| `E0501` | `raise`/`?` of an error type not in the function's error set |
| `E0502` | unhandled fallible result |
| `E0503` | `try` on a multi-type error set |
| `E0510` | capability used without `uses` or an enclosing `with` |
| `E0511` | `with` handler does not implement the interface |
| `E0512` | escaping closure uses a capability |
| `E0513` | a package reaches a capability that it has no permission for |
| `E0520` | `spawn` outside a `group` |
| `E0601` | impl is missing methods or has mismatched signatures |
| `E0602` | trait bound not satisfied / no impl for this type |
| `E0603` | orphan impl |
| `E0604` | duplicate impl |
| `E0701` | invalid `test`/`prop` item (e.g. non-`Arbitrary` property parameter) |
| `E0999` | construct is valid Ichor but not implemented by this compiler version yet |

Warnings use `warning[W....]` and never fail the build: `W0001` an unreachable match arm, `W0002` an
interpolation that is only an integer literal (`"a{2}"`, which is the text `a2`).
