# Standard library reference

This is the v1 library surface defined by [`SPEC.md`](../SPEC.md) §12, with the pieces that
other sections define (conversions from §2, built-in traits from §7, host interfaces from §9,
concurrency types from §11) gathered in one place.

Where the specification gives a full signature, it is shown. Where it gives only a name, only
the name is shown; the examples use those operations in the obvious way. The compiler
implements everything listed here.

Reading the signatures: a plain parameter reads its argument, `own` takes it, and `inout`
modifies it ([ownership.md](ownership.md)). A method that changes its receiver needs a
mutable receiver (`var`).

## Prelude

Always in scope, without an import:

| Group | Names |
|---|---|
| options and results | `Option`, `Some`, `None`, `Result`, `Ok`, `Err` |
| ordering | `Ordering`, `Less`, `Equal`, `Greater` |
| collections | `List`, `Map`, `Set`, `Box` |
| concurrency | `Channel`, `Mutex`, `Atomic`, `cancelled` |
| built-in traits | `Eq`, `Ord`, `Hash`, `Show`, `Copy`, `Default`, `Add`, `Sub`, `Mul`, `Div`, `Rem`, `Neg`, `Iterator`, `Arbitrary` |
| host interfaces | `Console`, `Fs`, `Clock`, `Env`, `Random`, `Net` |
| requests | `Request`, `Response` |
| output | `print`, `println`, `eprintln`, `dbg` |
| stopping | `panic(msg: str) -> Never`, `unreachable() -> Never`, `exit(code: i32) -> Never` |
| values | `swap`, `replace`, `take`, `min(a, b)`, `max(a, b)` |
| property tests | `assume` |
| error types | `ParseError`, `IoError`, `NetError`, `Closed` |
| test doubles | `BufferConsole`, `MemFs`, `FakeClock`, `FakeEnv`, `SeededRandom`, `FakeNet` |

### Functions

| Function | Meaning |
|---|---|
| `print(x)`, `println(x)`, `eprintln(x)` | shorthands for the `Console` methods; accept any `Show` value. Need `uses Console` outside `main` and tests |
| `dbg(x)` | prints `[file:line] x = <show>` to standard error; returns nothing; needs no capability; for debugging only |
| `panic(msg: str) -> Never` | stop the program: prints `panic: <msg>` and the location, exit status 70 |
| `unreachable() -> Never` | a panic, for code that should never run |
| `exit(code: i32) -> Never` | end the process; needs `uses Env` |
| `swap(&a, &b)` | exchange the values of two places |
| `replace(&place, v) -> T` | put `v` in the place and return what was there |
| `take(&place) -> T` | return what was there and leave `T.default()` behind (`T: Default`) |
| `min(a, b)`, `max(a, b)` | the smaller or larger of two values (`Ord`) |
| `assume(cond)` | in a `prop`: discard the current case when `cond` is false |
| `cancelled() -> bool` | whether the current task has been cancelled |

```ichor
fn main() {
    var a = "left"
    var b = "right"
    swap(&a, &b)
    let was = replace(&a, "centre")
    var n = 41
    let old = take(&n)
    println("{a} {b} {was} {old} {n} {min(3, 9)} {max(3, 9)}")    // centre left right 41 0 3 9
}
```

### Error types

| Type | Definition | Raised by |
|---|---|---|
| `ParseError` | `ParseError { text: str }`, derives `Show` and `Eq` | `T.parse`, `str.from_utf8` |
| `IoError` | `IoError { path: str, reason: str }`, derives `Show` and `Eq` | the `Fs` interface |
| `NetError` | `NetError { url: str, reason: str }`, derives `Show` and `Eq` | the `Net` interface |
| `Closed` | a unit struct | `Channel` operations |

## Numbers

Types: `i8 i16 i32 i64 u8 u16 u32 u64`, `f32 f64`.

| Operation | Meaning |
|---|---|
| `abs()` | absolute value |
| `pow(exp)` | power |
| `min(other)`, `max(other)` | smaller, larger |
| `clamp(lo, hi)` | limit to a range |
| `show()` | text form |
| `T.parse(s: str) -> T ! ParseError` | from text, for every numeric type |
| `T.MIN`, `T.MAX` | bounds, for every integer type |

Floats add `sqrt`, `floor`, `ceil`, `round`, `trunc`, `sin`, `cos`, `tan`, `ln`, `exp`,
`is_nan`.

Conversions:

| Form | Meaning |
|---|---|
| `T(x)` | lossless only: widening integers (`u8` to `u32`, `u32` to `i64`), any integer to `f64`, an integer of at most 16 bits to `f32`, `f32` to `f64`, `char` to `u32`, `u8` to `char`. Anything else is `E0310` |
| `T.wrap(x)` | integer to integer, two's-complement truncation |
| `T.sat(x)` | integer or float to integer, clamped to `T`'s range; NaN gives 0 |
| `T.try(x)` | integer or float to `T?`; `None` if `x` is not exactly representable |
| `char.try(x)` | integer to `char?`; `None` if no character has that number |
| `f32.from(x)`, `f64.from(x)` | the nearest float for any numeric value |

Arithmetic: `+ - *` and unary `-` on integers panic on overflow; `+% -% *%` wrap; `/` and `%`
panic on division by zero and on `MIN / -1`; shifts panic if the count is at least the bit
width.

```ichor
fn main() {
    let n: i64 = -7
    println("{n.abs()} {n.pow(2)} {n.clamp(-5, 5)} {n.min(3)}")     // 7 49 -5 -7
    let x = 6.25
    println("{x.sqrt()} {x.floor()} {x.ceil()} {x.round()}")        // 2.5 6.0 7.0 6.0
    println("{u8.MAX} {i8.MIN} {i16.sat(70_000)} {f64.from(n)}")    // 255 -128 32767 -7.0
}
```

### `std.math`

`import std.math` provides the constants `math.PI` and `math.E`.

## str

Owned, growable text. Always valid UTF-8, and **byte-indexed**: `len`, `find`, `slice` and
`byte` count bytes, not characters.

| Operation | Meaning |
|---|---|
| `len() -> u64` | length in bytes |
| `is_empty()` | whether the length is 0 |
| `chars() -> List<char>` | the characters |
| `bytes() -> List<u8>` | the bytes |
| `byte(i) -> u8` | one byte |
| `contains(s)`, `starts_with(s)`, `ends_with(s)` | substring tests |
| `find(s) -> u64?` | byte offset of the first occurrence |
| `split(sep) -> List<str>` | pieces between separators |
| `lines() -> List<str>` | pieces between line ends |
| `trim()` | without surrounding whitespace |
| `to_upper()`, `to_lower()` | case conversion |
| `replace(from, to) -> str` | every occurrence replaced |
| `slice(a, b) -> str` | bytes `a` up to `b` as a new string; panics off a char boundary |
| `repeat(n)` | `n` copies joined |
| `push(inout self, s: str)` | append text |
| `push_char(inout self, c: char)` | append one character |
| `clear()` | make empty |
| `str.from_chars(cs: List<char>) -> str` | build from characters |
| `str.from_utf8(bs: List<u8>) -> str ! ParseError` | build from bytes, checking them |
| `a + b` | concatenation into a new string |
| `==`, `<` and the other comparisons | compare bytes |

```ichor
fn main() {
    let s = "  Salt, pepper, thyme  "
    let clean = s.trim()
    println("{clean.len()} {clean.find("pepper")} {clean.starts_with("Salt")}")   // 19 Some(6) true
    println(clean.slice(0, 4).to_upper() + "!")                                    // SALT!
    println(clean.replace(", ", "/"))                                              // Salt/pepper/thyme
    var backwards = clean.split(", ")
    backwards.reverse()
    println(backwards.join(" < "))                                                 // thyme < pepper < Salt
    println(str.from_chars(['o', 'k']).repeat(2))                                  // okok
}
```

## List&lt;T&gt;

An owned, growable array. Literal: `[a, b, c]`.

| Operation | Meaning |
|---|---|
| `List.new()` | empty list |
| `List.with_capacity(n)` | empty list with room reserved |
| `List.filled(n, v)` | `n` copies of `v` |
| `len()`, `is_empty()` | size |
| `push(own v)` | add at the end |
| `pop() -> T?` | remove and return the last element |
| `insert(i, own v)` | add at index `i` |
| `remove(i) -> T` | remove and return the element at `i` |
| `clear()` | remove everything |
| `truncate(n)` | keep the first `n` |
| `xs[i]` | the element as a place; panics out of range |
| `get(i) -> T?` | a clone of the element, or `None` out of range |
| `first() -> T?`, `last() -> T?` | the ends |
| `contains(v)` | membership |
| `index_of(v) -> u64?` | where a value is |
| `reverse()` | in place |
| `sort()` | in place; `T: Ord` |
| `sort_by(f: fn(T, T) -> Ordering)` | in place, with your comparison |
| `swap(i, j)` | exchange two elements |
| `extend(own other)` | append another list |
| `slice(a, b) -> List<T>` | elements `a` up to `b` as a new list |
| `map`, `filter` | a new list from a function or a test |
| `fold(init, f)` | combine into one value |
| `each` | call a function on every element |
| `any`, `all` | whether a test holds for some or every element |
| `find(f) -> T?` | the first element passing a test |
| `count(f)` | how many pass a test |
| `enumerate()` | `(index, element)` pairs, in `for` |
| `join(sep) -> str` | for `List<str>` |
| `sum()` | for numeric elements |
| `into_iter()` | an owning iterator (see [Iterators](#iterators)) |

```ichor
fn main() {
    var xs = [5, 3, 8]
    xs.insert(1, 4)
    xs.extend([1, 9])
    println("{xs} {xs.len()} {xs.contains(8)} {xs.index_of(8)}")     // [5, 4, 3, 8, 1, 9] 6 true Some(3)
    let gone = xs.remove(0)
    xs.sort()
    xs.swap(0, 1)
    println("{gone} {xs} {xs.first()} {xs.get(99)} {xs.sum()}")      // 5 [3, 1, 4, 8, 9] Some(3) None 25
    println("{xs.slice(1, 3)} {List.filled(3, 'z')}")                // [1, 4] [z, z, z]
}
```

```ichor
fn main() {
    let xs = [5, 3, 8, 1]
    let big = xs.filter(x => x > 2)
    let squares = xs.map(x => x * x)
    let total = xs.fold(0, (acc, x) => acc + x)
    println("{big} {squares} {total}")                                    // [5, 3, 8] [25, 9, 64, 1] 17
    println("{xs.any(x => x > 7)} {xs.all(x => x > 1)}")                  // true false
    println("{xs.find(x => x < 4)} {xs.count(x => x % 2 == 1)}")          // Some(3) 3
}
```

## Map&lt;K, V&gt;

A hash map; `K: Hash + Eq`. **Iteration order is insertion order**, and removing an entry
keeps the order of the rest. Hashing is SipHash with a per-process random seed.

| Operation | Meaning |
|---|---|
| `Map.new()` | empty map |
| `len()`, `is_empty()` | size |
| `insert(own k, own v) -> V?` | add or overwrite; returns the previous value |
| `get(k) -> V?` | a clone of the value, or `None` |
| `has(k)` | whether the key is present |
| `remove(k) -> V?` | remove and return |
| `clear()` | remove everything |
| `keys() -> List<K>`, `values() -> List<V>` | in insertion order |
| `m[k]` | read: panics if the key is missing |
| `m[k] = v` | insert or overwrite |
| `m[k] += 1` | update in place; the key must exist |
| `update(k, own default, f: fn(inout V))` | insert `default` if the key is missing, then let `f` modify the value in place; one lookup. The key is copied only when it is inserted |
| `for (k, v) in m` | in insertion order |

```ichor
fn main() {
    var stock: Map<str, i64> = Map.new()
    stock["nails"] = 400
    stock["screws"] = 150
    stock["nails"] -= 25
    let before = stock.insert("glue", 3)
    println("{stock} {before} {stock.has("tape")}")      // {nails: 375, screws: 150, glue: 3} None false
    let removed = stock.remove("screws")
    println("{removed} {stock.keys()} {stock.len()}")    // Some(150) [nails, glue] 2
    println(stock.get("tape") else 0)                    // 0
    for item in ["glue", "tape", "tape"] { stock.update(item, 0, n => { n += 1 }) }
    println(stock)                                       // {nails: 375, glue: 4, tape: 2}
}
```

## Set&lt;T&gt;

A hash set; iterates in insertion order.

| Operation | Meaning |
|---|---|
| `Set.new()` | empty set |
| `insert(own v) -> bool` | add; `true` if it was not there before |
| `has(v)` | membership |
| `remove(v) -> bool` | remove; `true` if it was there |
| `len()`, `is_empty()`, `clear()` | size and reset |
| `for x in set` | in insertion order |

## Option&lt;T&gt; and Result&lt;T, E&gt;

`Option<T>`, also written `T?`, is `Some(x)` or `None`. `Result<T, E>` is `Ok(x)` or `Err(e)`.

| Type | Operations |
|---|---|
| `Option<T>` | `is_some()`, `is_none()`, `unwrap()` (panics on `None`), `unwrap_or(d)`, `map(f)` |
| `Result<T, E>` | `is_ok()`, `is_err()`, `unwrap()` |

Language forms that work with them: `opt else fallback`; `opt?` inside a function returning
an `Option`; `res?` to pass on an `Err`; `try e` to make a `Result` from a fallible call;
`match`, `if let`, `let ... else`. See [errors.md](errors.md).

```ichor
fn main() {
    let some: i64? = Some(4)
    let none: i64? = None
    println("{some.is_some()} {none.is_none()} {some.unwrap()} {none.unwrap_or(0)}")   // true true 4 0
    println("{some else 10} {none else 10}")                                           // 4 10
}
```

## Box&lt;T&gt;

One heap-allocated owned `T`; required for recursive types. `Box.new(v)` makes one, `*b` is
the place of the contents, and field access and method calls go through the box. `Show`
prints the contents.

## Iterators

`Iterator` is a trait with `type Item` and `next(inout self) -> Self.Item?`; `for` accepts
any value that implements it. Ranges and `into_iter()` values implement it.

Adapters for owning iterators: `map`, `filter`, `take`, `skip`, `zip`, `enumerate`,
`collect() -> List<Item>`, `fold`, `count`.

Iterators own what they yield. Walking a collection without consuming it is done with `for`
and with the eager `List` methods above (`map`, `filter`, `fold`, ...), not with iterators.

```ichor
fn main() {
    let squares = (1..=5).map(n => n * n).collect()
    println(squares)                                            // [1, 4, 9, 16, 25]
    let names = ["ash", "birch", "cedar"]
    let long = names.into_iter().filter(n => n.len() > 3).collect()
    println(long)                                               // [birch, cedar]
}
```

## Built-in traits

| Trait | Methods | Used by | Derivable |
|---|---|---|---|
| `Eq` | `eq(self, other: Self) -> bool` | `==`, `!=` | yes |
| `Ord` | `cmp(self, other: Self) -> Ordering` | `< <= > >=`, `sort`, `min`, `max` | yes (field order) |
| `Hash` | `hash(self, inout h: Hasher)` | `Map` and `Set` keys | yes |
| `Show` | `show(self) -> str` | interpolation, `println`, `assert` output | yes |
| `Copy` | marker | implicit copies | yes |
| `Default` | `default() -> Self` | `take`, `T.default()` | yes |
| `Add Sub Mul Div Rem` | `add(self, rhs: Self) -> Self` and so on | `+ - * / %` | no |
| `Neg` | `neg(self) -> Self` | unary `-` | no |
| `Iterator` | `type Item`; `next(inout self) -> Self.Item?` | `for` | no |
| `Arbitrary` | provided by the compiler | `prop` | yes |

`x.clone()` is built in for every type except tasks and closures; it is not a trait you
implement.

### How `Show` formats values

| Value | Text |
|---|---|
| integers | decimal |
| floats | the shortest form that round-trips, always with a `.` or an exponent: `1.0`, `0.1`, `1e21` |
| `bool` | `true`, `false` |
| `str`, `char` | themselves, without quotes, also inside containers |
| `()` | `()` |
| options and results | `Some(3)`, `None`, `Ok(1)`, `Err(x)` |
| lists | `[1, 2, 3]` |
| tuples | `(1, a)` |
| maps | `{k: v, k2: v2}` |
| sets | `{a, b}` |
| structs | `Point { x: 1.0, y: 2.0 }` |
| enum variants | `Circle(1.5)`, `Rect { w: 1.0, h: 2.0 }`, `Empty` |
| `Box<T>` | its contents |

## Host interfaces

Capabilities provided by the runtime; see [capabilities.md](capabilities.md).

| Interface | Methods | Test double |
|---|---|---|
| `Console` | `print(s: str)`, `println(s: str)`, `eprintln(s: str)`, `read_line() -> str?` | `BufferConsole` |
| `Fs` | `read(path: str) -> str ! IoError`, `write(path: str, data: str) ! IoError`, `append(path, data) ! IoError`, `exists(path) -> bool`, `is_dir(path) -> bool`, `is_link(path) -> bool`, `remove(path) ! IoError`, `list(path) -> List<str> ! IoError` | `MemFs` |
| `Clock` | `now_ms() -> u64`, `sleep(ms: u64)` | `FakeClock` (sleep advances virtual time at once) |
| `Env` | `args() -> List<str>`, `get(name: str) -> str?` | `FakeEnv` |
| `Random` | `next_u64() -> u64` | `SeededRandom` |
| `Net` | `get(url: str) -> Response ! NetError`, `send(url: str, request: Request) -> Response ! NetError` | `FakeNet` |

`is_dir` follows symbolic links and `is_link` does not, so a walk through directories that skips links
cannot run in circles. `read_line` returns a line without its line end, and `None` at the end of the input. Reading a file
that is not valid UTF-8 is an `IoError`; in lines, arguments, environment variables and file names,
bytes that are not valid UTF-8 are replaced by U+FFFD.

### Requests and responses

| Name | Meaning |
|---|---|
| `Request` | `{ method: str, headers: List<(str, str)>, body: str, timeout_ms: u64 }`; derives `Show`, `Eq` |
| `Request.get()`, `Request.post(body)`, `Request.new(method, body)` | without headers, with a time limit of 30 seconds |
| `with_header(name, value)`, `with_timeout(ms)` | take the request and return it changed |
| `Response` | `{ status: i64, headers: List<(str, str)>, body: str }`; derives `Show`, `Eq` |
| `Response.new(status, body)` | without headers |
| `ok() -> bool` | is the status 200 to 299? |
| `header(name) -> str?` | the first header of that name, in any letter case |

[Going online](capabilities.md#going-online) shows them in use.

## Concurrency types

See [concurrency.md](concurrency.md).

| Type | Operations |
|---|---|
| `Channel<T>` | `Channel.new(capacity: u64)` (0 = unbounded); `send(self, own v: T) ! Closed`; `recv(self) -> T ! Closed`; `try_recv(self) -> T?`; `close(self)`; `clone()` gives another handle to the same channel; `for x in ch` receives until closed |
| `Mutex<T>` | `Mutex.new(own v: T)`; `lock(f: fn(inout T) -> R) -> R` |
| `Atomic` | `Atomic.new(v: i64)`; `load()`; `store(v)`; `add(v) -> i64` (returns the new value) |

## std.json

`import std.json` provides `Json`, a value type for JSON data, with a parser and an encoder.

| Name | Meaning |
|---|---|
| `Json` | `Null`, `Bool(bool)`, `Int(i64)`, `Big(u64)`, `Number(f64)`, `Str(str)`, `Array(List<Json>)`, `Object(Map<str, Json>)`; derives `Eq`, `Show`, `Default` (`Json.default()` is `Null`) |
| `Json.parse(text: str) -> Json ! JsonError` | parse one JSON document |
| `v.encode() -> str` | the document in compact form (no extra whitespace) |
| `v.get(key: str) -> Json?` | a clone of an object member; `None` for the other variants and missing keys |
| `MAX_DEPTH` | the deepest nesting `parse` accepts: 128 levels of arrays and objects |

`JsonError` is an enum; every variant carries a 1-based `line` and `column` (the column counts
characters): `UnexpectedEnd`, `UnexpectedChar { found }`, `BadEscape { found }`, `BadUnicode`,
`BadNumber`, `NumberTooLarge`, `TooDeep { limit }`, `TrailingText`.

Decisions worth knowing:

- A number without a fraction or exponent is an `Int`, exact over the whole range of `i64`. Above
  that, up to the largest `u64`, it is a `Big`, also exact. Every other number is a `Number`, the
  nearest `f64`; so is an integer outside both ranges, which loses precision. A number too small becomes `0.0` or the
  nearest subnormal, and a number whose magnitude overflows `f64` (`1e999`) is `NumberTooLarge`.
- `parse` accepts exactly the JSON grammar: whitespace is space, tab, CR and LF; strings may
  not contain raw control characters; the escapes are `\" \\ \/ \b \f \n \r \t` and `\uXXXX`,
  where `\uXXXX` must be a Unicode scalar value (surrogate pairs combine).
- A repeated object key keeps its first position and takes the last value. Object equality
  ignores member order, like `Map`.
- `encode` writes `null` for a `Number` that is NaN or infinite, because JSON has no such
  value. Strings are quoted with the short escapes where they exist and `\u00XX` for other
  control characters; everything else is written as UTF-8. `encode` is recursive, so a `Json`
  built by hand and nested pathologically deep can overflow the stack (a panic, like any
  deeply nested value).

```ichor
import std.json.{Json}

fn main() {
    let doc = Json.parse(" \{\"name\": \"Ada\", \"scores\": [10, 20.5]} ") else Json.Null
    println(doc.encode())                                            // {"name":"Ada","scores":[10,20.5]}
    match doc.get("name") {
        Some(Json.Str(name)) => println("hello, {name}"),           // hello, Ada
        _ => println("no name"),
    }
    println(doc.get("nickname").show())                              // None
    match try Json.parse("[1, x]") {
        Ok(v) => println(v.encode()),
        Err(e) => println(e.show()),                                // UnexpectedChar { line: 1, column: 5, found: x }
    }
}
```

### Your own types: `deriving Json`

`deriving Json` turns a struct or enum into JSON and back. The module has to import `std.json`.

```ichor
import std.json

enum Role { Guest, Staff { since: i32 } } deriving Json, Show
struct User { name: str, age: u8, nick: str?, role: Role } deriving Json, Show
struct Team { users: List<User> } deriving Json, Show

fn main() ! json.DecodeError {
    let ada = User { name: "Ada", age: 36, nick: None, role: Staff { since: 1843 } }
    let text = json.encode(Team { users: [ada] })
    println(text)       // {"users":[{"name":"Ada","age":36,"nick":null,"role":{"Staff":{"since":1843}}}]}
    let team = json.decode<Team>(text)?
    println(team.users[0].name)                                      // Ada

    match try json.decode<Team>(text.replace("36", "\"old\"")) {
        Ok(_) => println("fine"),
        Err(e) => println(e),   // users[0].age: expected a whole number, found a string
    }
}
```

| Name | Meaning |
|---|---|
| `json.encode(value) -> str` | JSON text for a value of any type with a JSON form |
| `json.decode<T>(text: str) -> T ! DecodeError` | the value back |
| `value.to_json() -> Json`, `T.from_json(value: Json) -> T ! DecodeError` | the same, to and from a `Json` value |
| `JsonType` | the trait behind it: use it as a bound (`T: json.JsonType`), or implement it by hand for a form of your own |
| `DecodeError` | `NotJson(JsonError)` when the text is not JSON; `Mismatch { path, problem }` when it does not have the shape of the type |

What becomes what:

| Type | JSON |
|---|---|
| `bool`, `str`, integers, `f64`, `f32` | the same; `char` is a string of one character |
| `T?` | `null` or the value |
| `List`, `Set`, tuples of two or three | an array |
| `Map<str, T>` | an object |
| struct | an object, one member per field |
| `Guest` | `"Guest"` |
| `Staff(x)`, `Pair(x, y)`, `Rect { w: .. }` | `{"Staff": x}`, `{"Pair": [x, y]}`, `{"Rect": {"w": ..}}` |

Rules worth knowing:

- Members the type does not have are ignored. A missing member is an error, unless its field is an
  option: then it is `None`.
- An integer field takes only a whole number that fits. `300` for a `u8` and `1.0` for an `i64` are
  errors, never a changed value.
- NaN and the infinities are written as `null` and cannot be read back as a number. `Some(None)`
  reads back as `None`, because both are `null`.
- A value that nests more than 128 arrays and objects can be written but not read back.
- A field whose type has no JSON form (a closure, a `Map` with other keys) is `E0602`.

## std.url

| Name | Meaning |
|---|---|
| `encode(text: str) -> str` | `text` for use inside an address: ASCII letters, digits and `-._~` stay, every other byte becomes `%XX` |

```ichor
import std.url

fn main() {
    println("https://a.test/find?q={url.encode("salt & sea")}")      // https://a.test/find?q=salt%20%26%20sea
}
```
