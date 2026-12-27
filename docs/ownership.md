# Ownership

This page explains Ichor's memory model: the rules, the reasons for them, and what they cost.
It follows [`SPEC.md`](../SPEC.md) §6.

## The one idea

**References are second-class.** A reference in Ichor is never a value you can hold on to.
It exists in only two forms:

- a **parameter passing mode** — how an argument is handed to a function for the length of
  one call;
- a **lexically scoped binding** — the `x` of `for x in xs`, the bindings of a `match` arm,
  the handler of a `with` block.

A reference is never stored in a struct field, never put in a collection, never captured by a
closure that outlives the call it was written in, and never returned from a function. There is
no syntax for any of those.

### Why

A dangling reference needs two things: a reference, and a way for it to outlive the value it
points at. Languages that allow references to be stored have to track how long each one lives,
either at run time (a garbage collector, reference counts, generation checks) or at compile
time (lifetime annotations in signatures).

Ichor removes the second ingredient instead. Every reference is tied to a call or to a block
of source text, and the value it refers to is frozen for exactly that stretch. When the call
returns or the block ends, the reference is gone. Nothing can dangle because nothing can
outlive its scope, and the compiler can check this one function at a time, from signatures
alone. That is why there is no garbage collector, no reference counting of ordinary data, no
run-time ownership check, and no lifetime annotation anywhere in the language.

The cost is real, and it is described under [Trade-offs](#trade-offs) below.

## Owners, copies and moves

Every value has exactly one owner. When the owner goes out of scope the value is destroyed,
deterministically, in reverse order of declaration.

- **`Copy` types** are duplicated when used: all integers and floats, `bool`, `char`, `()`,
  tuples of `Copy` types, and structs and enums that say `deriving Copy`. Every field of a
  `deriving Copy` type must itself be `Copy` (`E0408`).
- **Everything else is a move type**: `str`, `List`, `Map`, `Set`, `Box`, function values,
  and other structs and enums. One exception costs nothing: a `let` bound directly to a named
  function (`let f = double`) owns nothing and may be used any number of times.

Using a move-type variable *as a value* moves it: `let b = a`, passing it to an `own`
parameter, returning it, putting it in a struct or collection, capturing it in an escaping
closure. After a move the variable is dead, and using it is `E0401`.

```ichor
fn main() {
    let a = [1, 2, 3]
    let b = a                  // the list moves from `a` to `b`
    println(b.len())
    // println(a.len())        // error[E0401]: use of moved value `a`

    var title = "draft"
    let old = title            // `title` is dead ...
    title = "final"            // ... until it is assigned again
    println("{old} -> {title}")

    let twin = old.clone()     // an explicit deep copy
    println("{old} {twin}")
}
```

- Assigning to a dead `var` revives it.
- A variable moved on some paths and not on others is "maybe moved", and using it is `E0401`.
- Moving a variable declared outside a loop from inside the loop body is `E0401`, unless
  every path assigns it again before the next iteration.
- `x.clone()` makes a deep copy. It exists for every type except tasks and closures.

## Parameter modes

| Declaration | Call site | Meaning |
|---|---|---|
| `x: T` | `f(e)` | **read.** The callee may read `x`. It may not modify it (`E0402`) or move it (`E0403`). If `e` is a place, nothing is copied. |
| `inout x: T` | `f(&place)` | **exclusive.** The callee may read, modify and replace `x`. The argument must be a mutable place marked with `&` (`E0404`). |
| `own x: T` | `f(e)` | **take.** The callee owns `x`. A move-type place given as the argument is moved. |

```ichor
struct Inventory { items: List<str>, capacity: u64 }

fn is_full(inv: Inventory) -> bool {                // read
    inv.items.len() >= inv.capacity
}

fn stock(inout inv: Inventory, own item: str) -> bool {    // exclusive + take
    if is_full(inv) { return false }
    inv.items.push(item)
    true
}

fn empty_out(own inv: Inventory) -> List<str> {     // take
    let Inventory { items, .. } = inv               // destructuring consumes `inv`
    items
}

fn main() {
    var inv = Inventory { items: List.new(), capacity: 2 }
    let added = stock(&inv, "rope")
    let label = "lamp"
    let also = stock(&inv, label)          // `label` is moved into the call
    let refused = stock(&inv, "anvil")
    println("{added} {also} {refused}")    // true true false
    println(empty_out(inv))                // [rope, lamp]
}
```

The read mode is the default because it is the common case and the cheap one: no copy, no
move, and the caller keeps the value. The `&` at the call site of an `inout` parameter is
there for the reader: you can see, without looking up the signature, which arguments a call
may change.

Method receivers follow the same three modes: `self`, `inout self`, `own self`. A call to an
`inout self` method needs a mutable place as the receiver, and no `&` is written:
`xs.push(1)`.

A **place** is something with a location: a variable, a field of a place (`p.x`), an index of
a place (`xs[i]`, `m[k]`), or the contents of a box (`*b`).

## The rules

### 1. Returns are owned

A function cannot return a borrow. A function that looks something up returns a copy, an
index, or the owned value itself:

```ichor
struct City { name: str, people: u64 }

fn largest_index(cities: List<City>) -> u64? {      // "which one": an index
    if cities.is_empty() { return None }
    var best: u64 = 0
    for (i, c) in cities.enumerate() {
        if c.people > cities[best].people { best = i }
    }
    Some(best)
}

fn largest_name(cities: List<City>) -> str {        // "what": a copy of the part you need
    match largest_index(cities) {
        Some(i) => cities[i].name.clone(),
        None => "",
    }
}

fn main() {
    var cities = [City { name: "Avo", people: 900 }, City { name: "Brill", people: 4000 }]
    println(largest_name(cities))                   // Brill
    if let Some(i) = largest_index(cities) {
        cities[i].people += 1                       // modify through the index
    }
    println(cities[1].people)                       // 4001
}
```

### 2. No moving out of a borrow or an element

Moving a move-type value out of a read parameter, out of `xs[i]` or `m[k]`, or out of a field
is `E0403`: it would leave a hole behind. The ways to get a value out are:

| You want | Write |
|---|---|
| a copy, leaving the original | `xs[i].clone()` |
| the element, removing it | `xs.remove(i)`, `xs.pop()`, `m.remove(k)` |
| all the parts of a value you own | `let Point { name, .. } = p` (consumes `p`) |
| to exchange two places | `swap(&a, &b)` |
| the old value, putting a new one in | `replace(&place, new)` |
| the old value, leaving the default | `take(&place)` (for `T: Default`) |

```ichor
struct Player { name: str, bag: List<str> }

fn main() {
    var p = Player { name: "Ilse", bag: ["map", "flint"] }
    // let bag = p.bag                        // error[E0403]: cannot move out of a field
    let bag = replace(&p.bag, List.new())     // take the bag, leave an empty one
    let old_name = replace(&p.name, "Ilse the Bold")
    println("{old_name} carried {bag}; {p.name} carries {p.bag.len()} things")
}
```

### 3. Exclusivity

Within one call, an `&place` argument (or an `inout self` receiver) must not overlap any
other argument passed by reference (`E0410`). Two places overlap if one is a prefix of the
other. `a[i]` and `a[j]` always count as overlapping, because the compiler does not reason
about index values. Distinct fields `p.x` and `p.y` do not overlap.

`Copy` arguments are evaluated to values first and never conflict, so `xs.push(xs.len())` is
fine.

```ichor
struct Ledger { debit: List<i64>, credit: List<i64> }

fn move_last(inout from: List<i64>, inout to: List<i64>) {
    if let Some(v) = from.pop() { to.push(v) }
}

fn main() {
    var l = Ledger { debit: [5, 7], credit: [1] }
    move_last(&l.debit, &l.credit)          // distinct fields: allowed
    // move_last(&l.debit, &l.debit)        // error[E0410]: the same place twice
    println("{l.debit} {l.credit}")         // [5] [1, 7]

    var grid = [[1, 2], [3, 4]]
    // move_last(&grid[0], &grid[1])        // error[E0410]: two elements of one list
    grid.swap(0, 1)                         // the list's own methods cover such cases
    println(grid)
}
```

This is the rule that makes `inout` safe: while a callee holds exclusive access to a place,
no other name for that place exists.

### 4. Lexical borrows freeze their source

- `for x in xs { ... }` — `x` borrows each element, and `xs` is read-only inside the body.
  Modifying `xs` there is `E0411`.
- `for x in &xs { ... }` — `x` is a mutable element, and `xs` itself is inaccessible in the
  body.
- `match place { ... }` and `if let P = place` — see the next rule.
- `with I = &place { ... }` — `place` is inaccessible inside the block
  ([capabilities.md](capabilities.md)).
- Variables captured by borrow in a `group`, `gather` or `first` block are read-only for the
  whole block ([concurrency.md](concurrency.md)).

```ichor
fn main() {
    var prices = [120, 80, 45]
    for p in &prices { p -= 5 }               // modify each element in place
    println(prices)                           // [115, 75, 40]

    var cheap: List<i64> = List.new()
    for p in prices {
        if p < 100 { cheap.push(p) }          // another list: fine
        // prices.push(p)                     // error[E0411]: `prices` is frozen by the loop
    }
    println(cheap)                            // [75, 40]
}
```

This rules out the classic bug of a collection changing underneath the loop that is walking
it.

### 5. Match modes

When the scrutinee of a `match` (or `if let`) is a place, the compiler picks one of three
modes from how the arms use their bindings:

- **Borrowing match** (the default). Move-type bindings borrow from the scrutinee, which is
  read-only inside the arm.
- **Consuming match.** If any arm moves a move-type binding — returns it, stores it, passes
  it to an `own` parameter — the whole match consumes the scrutinee. It must be an owned,
  movable variable (else `E0403`), and it is dead afterwards.
- **Mutable match**, written `match &place { ... }`. Bindings are mutable borrows, and the
  scrutinee is inaccessible inside the arms.

```ichor
enum Slot { Empty, Holding(str) }

fn label(s: Slot) -> str {                 // borrowing: `item` is only read
    match s {
        Empty => "nothing",
        Holding(item) => "a {item}",
    }
}

fn unwrap_item(own s: Slot) -> str {       // consuming: `item` is returned
    match s {
        Empty => "",
        Holding(item) => item,
    }
}

fn shout(inout s: Slot) {                  // mutable: `item` is modified in place
    match &s {
        Empty => {},
        Holding(item) => item.push("!"),
    }
}

fn main() {
    var s = Holding("kettle")
    shout(&s)
    println(label(s))            // a kettle!
    println(unwrap_item(s))      // kettle!
}
```

When the scrutinee is not a place (a call result, a literal), the bindings own their parts.
`let` destructuring always consumes, or copies for `Copy` parts.

### 6. Closures

A closure literal passed directly to a non-escaping parameter borrows what it uses. A closure
that is stored, returned, or passed to an `own` parameter takes its captures by move (by copy
for `Copy` types) and holds no borrows. So an escaping closure is an ordinary owned value.

A closure bound with `let` that is only called, or passed to a parameter that cannot keep it, never
leaves its block. It may read parameters and loop variables, which it could not take. Details are in
[tour.md](tour.md#closures).

### 7. `defer`

`defer expr` runs `expr` when the enclosing block exits by any path — falling off the end,
`return`, `break`, `continue`, `?`, `raise` — in reverse order of registration. Panics abort
the process and do not run defers.

## Box

`Box<T>` is one heap-allocated, owned `T`. It is what a recursive type uses for indirection.
`Box.new(v)` makes one, `*b` is the place of the contents, and field access and method calls
go through the box automatically. A box is a move type, and its contents are destroyed with
it.

```ichor
struct Node { value: i64, next: Option<Box<Node>> }

fn total(n: Node) -> i64 {
    match n.next {
        Some(rest) => n.value + total(*rest),
        None => n.value,
    }
}

fn main() {
    let tail = Node { value: 3, next: None }
    let head = Node { value: 4, next: Some(Box.new(tail)) }
    println(total(head))        // 7
}
```

## Trade-offs

The model is deliberately restrictive. These are the things it makes harder, stated plainly.

**No reference can be stored, so some structures need indices or copies.**

- A struct cannot hold a view into another value. There is no borrowed string slice type and
  no iterator that points into a collection: `s.slice(a, b)` and `xs.slice(a, b)` return new
  owned values, and iterators own what they yield. A parser that would keep slices of its
  input in other languages keeps `(start, end)` offsets or copies the pieces.
- A function cannot return a reference to something inside its argument. "Find the entry and
  let me edit it" becomes "find the index, then edit `xs[i]`", as in rule 1 above.
- Graphs, trees with parent links, and doubly linked lists cannot be built from pointers
  between nodes. The usual representation is an arena: a `List` of nodes that name each
  other by index.

```ichor
struct Station { name: str, links: List<u64> }      // links are indices into the network

struct Network { stations: List<Station> }

impl Network {
    fn add_station(inout self, name: str) -> u64 {
        self.stations.push(Station { name: name.clone(), links: List.new() })
        self.stations.len() - 1
    }

    fn connect(inout self, a: u64, b: u64) {
        self.stations[a].links.push(b)
        self.stations[b].links.push(a)
    }

    fn neighbours(self, a: u64) -> List<str> {
        var names: List<str> = List.new()
        for i in self.stations[a].links {
            names.push(self.stations[i].name.clone())
        }
        names
    }
}

fn main() {
    var net = Network { stations: List.new() }
    let dock = net.add_station("Dock")
    let mill = net.add_station("Mill")
    let quay = net.add_station("Quay")
    net.connect(dock, mill)
    net.connect(dock, quay)
    println(net.neighbours(dock))       // [Mill, Quay]
}
```

An index is not checked the way a reference would be. An index that is out of range panics;
an index that is in range but stale (the node it meant was removed and another took its
place) silently names the wrong node. That is a logic error, never a memory error, but it is
a class of bug that the compiler does not catch for you.

**Copies are explicit and sometimes necessary.** `List.get`, `Map.get`, `first` and `last`
return clones, because they cannot return a borrow. Reading through a place (`m[k].len()`,
`xs[i].name`) copies nothing, so prefer it where it fits; where you need the value itself and
must leave the original, you write `.clone()` and pay for it.

**Exclusivity is checked per place, not per index.** `a[i]` and `a[j]` are treated as
overlapping even when you know `i != j`. Use the collection's own operations (`xs.swap(i, j)`),
`swap`/`replace`/`take`, or restructure so the two things live in different fields.

**Borrows are lexical.** A `for` loop freezes its collection for the whole body, and a `match`
freezes its scrutinee for the whole arm, even on paths that no longer need the borrow.
Collecting the changes during the loop and applying them after it is the standard answer.

**Shared mutable state is limited to concurrency types.** Ordinary data has one owner and no
reference counts. Sharing between tasks goes through `Channel`, `Mutex` and `Atomic`.

What you get in exchange: no lifetime annotations, no garbage collector, signatures that say
exactly what a call may do to each argument, and a checker whose rules fit on this page. The
[benchmarks](../README.md#benchmarks) compare whole programs with C. They do not separate out
what these ownership rules cost or save, and that has not been measured.
