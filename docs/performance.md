# Performance

How Ichor programs get fast, which habits help, and how to measure. The benchmark results are in
the [README](../README.md#benchmarks).

## Build with `--release`

```sh
ichor build main.ic -o main --release
```

The default build is meant for editing and testing: it compiles quickly and does not optimise.
Never time it. `--release` runs `gcc -O3` with link-time optimisation. Integer overflow, array
bounds and division by zero are checked in both.

## What the compiler does

- **Checks move out of loops.** In a loop over a range, an index such as `xs[i]` is compared with
  the length once before the loop, when nothing in the body can change the length. Counters such
  as `n += 1` are treated the same way. If the comparison fails, a fully checked copy of the loop
  runs instead, so a panic still happens at the same iteration.
- **Generics and closures are specialised.** `xs.map(x => x * 2)` compiles to a loop with the
  multiplication in it.
- **Pieces of text are not copied when they are only read.** `for line in text.lines()` and
  `let parts = line.split(",")` refer to the original text if the compiler can see that neither
  changes meanwhile.
- **Small allocations come from per-thread pools**, so creating and dropping boxes, short lists
  and strings is cheap.

## Habits that help

**Index over a range when you need the position.** The bounds check is made once.

```ichor
fn dot(a: List<f64>, b: List<f64>) -> f64 {
    var sum = 0.0
    for i in 0..a.len() { sum += a[i] * b[i] }
    sum
}

fn main() { println(dot([1.0, 2.0], [3.0, 4.0])) }    // 11.0
```

**Reserve room when you know the size.** `List.with_capacity(n)` avoids growing the list.

**Use `update` for maps.** It looks the key up once, and copies the key only when it is new.

```ichor
fn main() {
    var seen: Map<str, u64> = Map.new()
    for word in "a b a".split(" ") { seen.update(word, 0, n => { n += 1 }) }
    println(seen)    // {a: 2, b: 1}
}
```

**Build text with `push`.** `s = s + piece` copies the whole text every time; `s.push(piece)`
appends.

**Give values away instead of cloning them.** If you will not use a value again, pass it to an
`own` parameter. `.clone()` on a list or map copies every element.

**Lists of structs are flat.** The elements lie next to each other in memory, without a pointer
for each one. Use `Box` only where a type contains itself.

## Costs to know about

- `Map` and `Set` hash with SipHash and a random key, which protects against crafted input, and
  keep insertion order. A specialised table can be faster.
- `s.chars()` makes a list. To look at ASCII text, `s.byte(i)` over `0..s.len()` is cheaper.
- `xs.get(i)` returns a clone. `xs[i]` refers to the element.
- A task is an operating system thread. Give each one a substantial piece of work.
- `Fs.read` loads a whole file and checks that it is valid UTF-8.

## Measuring

Time the executable, not `ichor run`, which also compiles. Repeat the run and keep the best time.
The benchmarks do that for several languages, and compare every output before timing:

```sh
node bench/langs.mjs --only ichor,c --runs 10
```

To see what a function turned into, read the generated C:

```sh
ichor emit-c main.ic
```
