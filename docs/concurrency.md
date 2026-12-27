# Structured concurrency

Ichor runs tasks only inside three kinds of block — `group`, `gather` and `first` — and such
a block does not finish until every task it started has finished. This page follows
[`SPEC.md`](../SPEC.md) §11.

## Why structured

A task that can outlive the code that started it can also outlive the data that code owned.
Ichor's memory model has no stored references ([ownership.md](ownership.md)), and concurrency
keeps to the same shape: a task's lifetime is a block of source text. Because the block
waits for its tasks, they can safely **borrow** the variables around it, and nothing needs to
be reference-counted or copied just to be shared for reading.

It also means there is no detached task to forget about. When a block ends, its work is done
or its failure has been reported.

Tasks are OS threads.

## `group` and `spawn`

`group { ... }` runs its body, and returns when the body and every task spawned in it are
done. `spawn expr` starts a task; it is allowed only lexically inside a `group` (`E0520`).

```ichor
fn scan(shelf: List<str>, wanted: str, hits: Channel<str>) {
    for title in shelf {
        if title.contains(wanted) { hits.send(title.clone()) else {} }
    }
}

fn main() {
    let north = ["Tides", "Tidal Charts", "Knots"]
    let south = ["Riptide", "Sails"]
    let hits: Channel<str> = Channel.new(0)
    group {
        spawn scan(north, "Tid", hits)
        spawn scan(south, "tid", hits)
    }                                   // both scans have finished here
    hits.close()

    var found: List<str> = List.new()
    for h in hits { found.push(h) }     // receives what is queued, until closed and empty
    found.sort()
    println(found)                      // [Riptide, Tidal Charts, Tides]
}
```

A task can also be a block: `spawn { let x = crunch(); results.send(x) else {} }`.

## What a task may touch

- A task body captures `Copy` variables by copy and other variables by **read borrow**.
- Every variable captured by borrow is read-only for the whole block, for the tasks and for
  the block's own code alike (`E0411`).
- A task body may not modify a captured variable (`E0421`).

So tasks can share any amount of data for reading at no cost, and they exchange or
accumulate results through three types built for it: `Channel<T>`, `Mutex<T>` and `Atomic`.
Their methods take a read receiver, which is why they work through a read borrow.

## `gather`: run all, keep all results

`gather { e1, e2, ... }` evaluates each expression in its own task and yields a tuple of the
results.

```ichor
fn word_count(text: str) -> u64 { text.split(" ").len() }

fn longest_line(text: str) -> u64 {
    var best: u64 = 0
    for line in text.lines() { best = max(best, line.len()) }
    best
}

fn main() {
    let text = "one two three\nfour five"
    let (words, widest) = gather { word_count(text), longest_line(text) }
    println("{words} words, widest line {widest}")
}
```

If the expressions are fallible, the `gather` expression is fallible with the union of their
error sets. On the first failure the others are cancelled, all are awaited, and that error is
the result:

```ichor
struct Offline { host: str } deriving Show

fn ping(host: str, ms: u64) -> u64 ! Offline uses Clock {
    if host.is_empty() { raise Offline { host: host.clone() } }
    Clock.sleep(ms)
    ms
}

fn slower_of(a: str, b: str) -> u64 ! Offline uses Clock {
    let (x, y) = gather { ping(a, 30), ping(b, 10) }?
    max(x, y)
}

fn main() {
    println(slower_of("east", "west") else 0)       // 30
    println(slower_of("east", "") else 0)           // 0
}
```

## `first`: run all, keep the first result

`first { e1, e2, ... }` runs every expression (they must all have the same type), yields the
result of the first to finish, and cancels and awaits the others.

```ichor
fn ask(mirror: str, delay_ms: u64) -> str uses Clock {
    Clock.sleep(delay_ms)
    "answer from {mirror}"
}

fn main() {
    let winner = first { ask("east", 400), ask("west", 20) }
    println(winner)
}
```

A common use is a time limit: race the work against a `Clock.sleep`.

## Cancellation is cooperative

Nothing stops a task from outside. Cancelling a task sets a flag, and the task finds out in
one of three ways:

- `cancelled() -> bool` reports whether the current task was cancelled;
- `Clock.sleep` returns early when cancelled;
- blocking `Channel` operations raise `Closed` when cancelled.

A long computation that should be cancellable checks the flag now and then:

```ichor
fn smallest_factor(n: u64) -> u64 {
    var d: u64 = 2
    while d * d <= n {
        if cancelled() { return 0 }
        if n % d == 0 { return d }
        d += 1
    }
    n
}

fn main() {
    let f = first { smallest_factor(1_000_003), smallest_factor(91) }
    println(f)
}
```

Because `gather` and `first` await the tasks they cancel, a task that never checks will delay
the block until it finishes on its own.

## Channels

`Channel<T>` is a queue that tasks send values into and receive values from.

| Operation | Meaning |
|---|---|
| `Channel.new(capacity: u64)` | a new channel; capacity 0 means unbounded |
| `send(self, own v: T) ! Closed` | queue a value; blocks while a bounded channel is full |
| `recv(self) -> T ! Closed` | take the next value; blocks while the channel is empty |
| `try_recv(self) -> T?` | take the next value if there is one, without blocking |
| `close(self)` | no more values will be sent |
| `clone()` | another handle to the **same** channel |
| `for x in ch` | receive until the channel is closed |

`send` takes its value with `own`: the value moves into the channel and comes out, owned, at
the receiver. Nothing is shared between the two tasks.

```ichor
struct Job { id: u64, payload: str }

fn produce(jobs: Channel<Job>) {
    let last: u64 = 4
    for id in 1..=last {
        jobs.send(Job { id, payload: "parcel {id}" }) else { return }
    }
    jobs.close()
}

fn consume(jobs: Channel<Job>, done: Atomic) {
    for job in jobs {
        if job.payload.len() > 0 { let _ = done.add(1) }
    }
}

fn main() {
    let jobs: Channel<Job> = Channel.new(2)       // at most two jobs waiting
    let done = Atomic.new(0)
    group {
        spawn produce(jobs)
        spawn consume(jobs, done)
    }
    println("{done.load()} jobs done")            // 4 jobs done
}
```

## Mutex

`Mutex<T>` owns a value and lends it out to one task at a time. There is no guard object to
hold on to — that would be a stored reference. Instead `lock` takes a closure:

`m.lock(f: fn(inout T) -> R) -> R`

The closure gets exclusive access to the contents for as long as it runs, and whatever it
returns is the result of `lock`.

```ichor
fn count_words(text: str, counts: Mutex<Map<str, i64>>) {
    for w in text.split(" ") {
        counts.lock(m => {
            let seen = m.get(w) else 0
            m[w.clone()] = seen + 1
        })
    }
}

fn main() {
    let pages = ["the cat sat", "the dog sat", "the end"]
    let counts: Mutex<Map<str, i64>> = Mutex.new(Map.new())
    group {
        spawn count_words(pages[0], counts)
        spawn count_words(pages[1], counts)
        spawn count_words(pages[2], counts)
    }
    let the = counts.lock(m => m["the"])
    let sat = counts.lock(m => m["sat"])
    println("the: {the}, sat: {sat}")          // the: 3, sat: 2
}
```

Keep the closure short, and do not lock the same mutex again from inside it.

## Atomic

`Atomic` is a shared `i64`: `Atomic.new(v)`, `load()`, `store(v)`, and `add(v)`, which
returns the new value. When the new value is not needed, discard it with `let _ = a.add(1)`.

```ichor
fn main() {
    let hits = Atomic.new(0)
    group {
        spawn { for _ in 0..1000 { let _ = hits.add(1) } }
        spawn { for _ in 0..1000 { let _ = hits.add(1) } }
    }
    println(hits.load())        // 2000
}
```

## Capabilities in tasks

Task bodies may use capabilities, because `group`, `gather` and `first` are scoped and a
handler cannot escape through them. Calls into one handler from several tasks are serialised,
so a handler does not need its own locking. See [capabilities.md](capabilities.md).

## Bugs that depend on timing

`ichor run FILE --record REC` keeps the order in which tasks used what they share, and `ichor replay FILE REC` repeats it. A
failure that needs an unlucky moment then happens every time. See
[programs with tasks](cli.md#programs-with-tasks). To see what each task was doing, add `--trace` or
`--step`: [find out what a task was given](cli.md#find-out-what-a-task-was-given).

## Errors you will meet

| Code | Meaning |
|---|---|
| `E0520` | `spawn` outside a `group` |
| `E0421` | a task body modifies a captured variable |
| `E0411` | a variable borrowed by the tasks is modified inside the block |

Examples and fixes are in [diagnostics.md](diagnostics.md).
