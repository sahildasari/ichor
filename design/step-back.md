# Design: stepping backward through a crash

Written 2026-12-27 for item 8 of [`PLAN.md`](../PLAN.md). **All four stages are built**: `--trace`, `--step`, `last`, and tasks.

**Goal:** a crash caused by a value that was set much earlier can be traced to that line from the recording alone.

**In short:** a replay is exact, so "go back" means "run again and stop earlier". The replayed program is compiled with a counter
that goes up at every statement. Each command of the user runs the program once from the start to some count, prints what it finds
there and ends. No state is saved, and no process is kept alive between commands. The most useful command is not "one step back" but
`last x`: go to the step that last changed `x`.

## 1. What it looks like

This program divides by zero, because the input has a letter `O` where a zero belongs:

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

The panic names line 13. The mistake is on line 6. The session that leads there:

```text
$ printf 'tea 300 20\nrice 450 1O\nsalt 90 3\n' | ichor run shop.ic --record shop.rec
panic: division by zero
  at shop.ic:13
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
```

Two more `next` lead to line 6, and a third to its `_ => 0`: there the letter became a zero.

## 2. What a step is

A step is the moment **before** one of these runs:

- a statement;
- the last expression of a block, if it is the block's value, and the body of a `match` arm, a `catch` arm or a closure;
- the condition of `if`, `while` and a guard, each time it is evaluated. What `if let`, `while let` and `match` look at counts as a condition;
- each round of a `for`, and the check that ends it;
- the expression of a `defer`, when it runs;
- the closing brace of a `group`, where it waits for its tasks.

An `if`, `match`, loop, block or `group` is no step of its own, since its parts are. `a else b` is a `match` to the compiler, so it counts like one.

Steps are counted from 1, from the start of the program. Code of the prelude and `std/` has no steps: a call into it is part of the
step that made it. If it calls back a function of the program (`xs.map(x => ..)`), the steps of that function count.

The number of a step is the same in every replay of one recording with one source, because the program does the same things in the same order. If
the source changed since the recording, the numbers are those of the source as it is now.

A panic happens during a step. So the last step shows the values just before the line that failed, which is what one wants to see.

With tasks there is one count per task, and a step is a task and a number. See [section 7](#7-tasks).

## 3. Commands

Read from standard input. That is free, since the program's own input comes from the recording.

| Command | Goes to |
|---|---|
| `back`, `next` | the step before or after, without going into functions that are called |
| `back in`, `next in` | the step before or after, whatever function it is in |
| `last PLACE` | the last step before this one that changed the place: `x`, `p.name`, `xs[3]`, `m["key"]` |
| `up`, `down` | the caller, or back: which function's variables are shown. The step stays the same |
| `go N` | step N |
| `task N` | another task ([section 7](#7-tasks)) |

`show PLACE` prints a value in full, `where` lists the calls, `output` prints what the program had printed by then, `quit` ends. Short
forms are the first letters (`b`, `n`, `bi`, `ni`, `l`). An empty line repeats the last command.

`last` in detail: the place is looked up again after every step while its function runs, a place that does not exist yet counts as a value of its
own, and the last step after which it differs is the answer. This finds changes made through `inout` parameters without knowing about them. If a
parameter has had its value since the function was entered, `last` says so and names the call, and the user goes on with `up`.

The place is also looked up when a function ends. Without that, `items.push(parse(line))` would look like a change made by the last step of `parse`.
While the library works on the value (`<in use>`), nothing is compared, so `sort_by` is one change, made by the step that called it.
A variable that another one of the same name hides stays in the tables of the sites without its name, or it would seem to go away and come back.

Two decisions:

- **No breakpoints in the first version.** `last` and `go` cover the goal. `dbg` exists for the rest.
- **The program's output is not repeated** at every command. It is shown once, at the start, and by `output`.

Ctrl-C during a run stops at the step reached so far and shows it. This also covers a program that hung in a loop and was killed while it was recorded.

## 4. `--trace`

`ichor replay FILE REC --trace` needs only the functions and the host calls, no variables. It is the first stage, because it tests the counter
and the frames:

```text
     1  main
     2    Console.read_line -> "tea 300 20"
     4    parse (shop.ic:22)
     8    Console.read_line -> "rice 450 1O"
        ..
    23    cheapest (shop.ic:24)
    29  panic: division by zero, at shop.ic:13
```

A call has the number of the first step in it, an answer that of the step it came in. The trace goes to standard error, after the program's own message.
It has the last 200 lines, or as many as `--trace=N` says. Texts are cut at 60 characters. The output may hold secrets, like the recording itself.

## 5. Showing variables without reading freed memory

This is the part that can go wrong. A C variable whose value has been moved away still has its old bits, and they point to memory that may be
freed. A tool that prints it would crash or, worse, show a wrong value.

What helps is already in the generated code (`src/emit_own.ts`):

- Every variable that owns memory has a flag `NAME_live`, which is cleared when the value is moved and set when it gets a new one.
- A value cannot be moved out of a field or an element (`E0403`), so a value is there as a whole or not at all.
- Other variables borrow, and the borrow checker does not let what they borrow from be moved or changed while they are in use.

### How it is generated

Only with `--step` or `--trace`. Ordinary programs, and recordable ones, do not change.

- Each function of the program has a **frame**: its name, the caller's frame, the step at which it began, the current **site**, and the addresses of
  its variables and their flags, filled in where they are declared.
- Each step has a site, a constant: line, and which variables are in scope there. The step stores the site in the frame, adds 1 to the counter, and compares it
  with the number to stop at.
- Each type that is shown has a **description**, a constant: struct with names, offsets and types of its fields, enum with its variants,
  list, map, and so on. One function in the runtime prints any value from it, another finds `p.xs[3]`, a third hashes a value for `last`.

The descriptions do not use `Show`. A `Show` written by hand is code of the program: it could panic, or never end, or hide the field that is wrong. So
every type can be shown, and a type without a useful form (function, channel, handler) as its kind, like `<channel>`. Printing allocates nothing.

### Rules

1. A variable is shown only if it is in the site's list and its flag, if it has one, is set. If the flag is not set, it says `moved`.
2. **Leaving a block puts the site of the enclosing statement back.** Otherwise `{ let y = ..; f(y) } + g()` would show the destroyed `y` during `g()`.
   A jump (`break`, `return`, `?`) is followed by a step of its own or by the end of the frame.
3. **A variable is not shown while the runtime is changing it.** `xs.sort_by(f)` calls `f` while `xs` is half sorted, and `m.update(k, v, f)` lets
   `f` change an entry of `m` in place. So around a call into the runtime, the prelude or `std` that can run code of the program and gets something as `inout`, the address of that is marked
   `in use`, until the call returns. Every variable, field or element at that address then shows `<in use>`, in all frames. Assigning `m[k] = v` counts as such a call if the
   keys have a hand-written `Hash` or `Eq`.
4. Strings that are views (`src/emit_view.ts`) and range loops with an unchecked copy (`src/emit_loop.ts`) are switched off, since both only save time.

If a place comes up that these rules do not cover, the variable is not shown. A gap is acceptable, a wrong value is not.

## 6. Cost

Every command runs the program again up to a step, so what matters is how fast it runs. A probe added the counter, the frames and the addresses of all
variables to each statement of six programs in `bench/`, without conditions, last expressions, flags and descriptions. Seconds, best of 3 runs for the first two
columns, one run for the others:

| | `--release` | probe, `-O1` | today's `ichor run` (`-O0`) | probe, comparing one number at every step (`last`) | steps |
|---|---|---|---|---|---|
| `nbody` | 0.21 | 0.77 | 0.79 | 1.67 | 770 million |
| `fannkuch` | 0.17 | 0.52 | 1.21 | 1.10 | 420 million |
| `word_count` | 0.28 | 0.27 | 0.53 | 0.34 | 60 million |
| `int_map` | 0.30 | 0.36 | 1.32 | 0.44 | 33 million |
| `sorting` | 0.14 | 0.16 | 0.31 | 0.16 | 3 million |
| `binary_trees` | 0.12 | 0.16 | 0.33 | 0.16 | 0.2 million |

(The probe columns are the same program, run in two ways.)

So a stepping build should use `-O1`. In the probe it was no slower than what `ichor run` does today, at 0.8 to 1 billion steps per second in the two
programs with the most steps. `-O1` makes the C compiler slower: 0.7 instead of 0.2 seconds for `examples/hunt`, once per session.

**What stage 1 costs**, conditions, last expressions and calls included, measured the same way on 2026-12-27 (`node tests/step.mjs --measure`):

| | `ichor run` | replay with `--trace` | steps |
|---|---|---|---|
| `nbody` | 0.78 | 0.31 | 875 million |
| `fannkuch` | 1.22 | 0.46 | 549 million |
| `word_count` | 0.49 | 0.25 | 57 million |
| `int_map` | 1.21 | 0.43 | 47 million |
| `sorting` | 0.29 | 0.26 | 31 million |
| `binary_trees` | 0.32 | 0.25 | 60 million |

It is faster than the probe because no address of a variable is taken yet, so the C compiler can still keep variables in registers. Stage 2 takes them, and
that costs time. One build serves `--trace` and `--step`, measured on the same day:

| | `ichor run` | replay in the stepping build |
|---|---|---|
| `nbody` | 0.78 | 1.47 |
| `fannkuch` | 1.23 | 0.99 |
| `word_count` | 0.49 | 0.30 |
| `int_map` | 1.23 | 0.44 |
| `sorting` | 0.29 | 0.27 |
| `binary_trees` | 0.33 | 0.33 |

`nbody` is close to the limit of twice the time (section 9).

`last` in the real build, comparing at every step of the function that ends the program (2026-12-27, once each, seconds): 1.1 to 1.6 for the numbers in `word_count`,
`int_map` and `sorting`, 6.9 for one in `fannkuch` (549 million steps in one function), and over 30 for the maps and lists of up to a million elements in
`word_count`, `int_map` and `sorting`. So `last` first compares only the 1000 steps before the current one, then 100,000, then 10 million, then all. Each try runs the program again.

A first version with a `volatile` counter took 1.65 s for `nbody`; now each round of a loop has a barrier instead, which keeps the counter
right for Ctrl-C.

Consequences:

- **No saved states.** For a run of a second or two, every command answers in about that time. `fork` could keep copies of the process at some
  steps, but not with threads. Only if real recordings prove too slow.
- `last` on a big list is slow, because it hashes the list at every step. `last xs[3]` is fast. After two seconds a message says that it looks further back and that Ctrl-C stops it.

## 7. Tasks

The recording keeps the order of what tasks share, and nothing about what they do in between. So the steps of each task are the same in
every replay, but there is no fixed order between a step of one task and a step of another.

- The session starts in the task that ended the program. `task 3` changes to another one, at the step last visited there, or first at its last one that is certain.
  `task` lists them.
- When a task stops at its step, the others run on until they wait for it or end. Only the variables of the stopped task are shown, because only they are
  known to stand still. What it borrowed from its parent is shown too: nobody can change that while the task runs.
- What is inside a channel, a mutex or an atomic is not shown.
- Another task's last steps after its last recorded event can differ between replays, since the program ended while it was running. The tool does not offer
  steps after that event, except for the task that ended the program.

Decided while building it:

- **What is certain.** A task publishes its step at each event, while it has the turn. At the end those numbers are the same in every replay. All steps of a
  task are certain if it was joined before its parent's last event, and those of the task that ended the program. If a replay stops because no task can go on, all stand still, so all their steps count.
- **Numbers.** Tasks are numbered when they are started, which is an event, so the numbers are the same in every replay.
- **Handlers.** What a task borrowed stands still, with one exception: a handler, which its tasks can change through its methods. It shows `<in use>` while the task that installed it has tasks running.
  Inside a method it is shown, since a call holds the handler's lock.
- **Output.** `output` stops at the step and then waits for the task's next turn. By then everything that comes before it in the recorded order has been printed, and nothing after it.
- **Trace.** Only the lines of the task that ended the program are printed. One list of all tasks in the order of their events was considered: it would need the lines of every task
  until the end, and suggest an order between calls that is not known. Each other task gets one line.
- **Ctrl-C** is answered by a task that is running, not by one that waits.
- **Stack.** Each task gets the larger stack of section 8 too. It is only reserved, and used when needed.

## 8. What it will not do

- **Change a value and go on.** The recording fits only the run that was recorded.
- **Evaluate expressions.** `last` and `show` take places. A call could change the program.
- **Stack overflow.** The stepping build needs more stack for each call, so it would overflow at another depth. It gets a larger stack and
  shows where it is when the recording ends or the stack does. The number of the step is then not the one of the recorded crash.
- **Step into `std/`.** Its variables would not mean much to the reader.

## 9. Tests, and when to stop

1. **Same behaviour.** Every program in `tests/run/` and `tests/panic/` that can be recorded: the stepping build has to replay with the same output, message and status.
2. **No bad reads.** The same programs under AddressSanitizer, with all variables of all frames printed at every step (for long programs, at the first and the last few thousand). This is the
   test for section 5. It needs cases for each rule: moved, moved in one branch, a block inside an expression, `defer`, early `return`, `sort_by`, `Map.update`, closures,
   `inout` through three calls.
   With tasks both are done under ThreadSanitizer too (`--tsan`), and every trace, list of tasks and last step must be the same in a second replay.
3. **Right values.** Put `dbg(x)` before a few statements of each program, record, and compare its text with what `--step` shows for `x` there. The
   two ways share no code. This found two mistakes: `dbg` and `panic` cut a text at a NUL character, and a `'` in a character was not escaped.
4. **Right `last`.** Compare with the slow way: show the place at every step and find the last difference. About 5000 lookups in the programs of the
   test suite. This found one mistake, with a variable declared again under the same name.
5. **The goal.** The session of section 1 as a test, and three programs with planted mistakes, written by somebody who does not know the tool's code.
   The three programs exist (`tests/panic/stepping/`), but the author of the tool wrote them, so this part is still open.

Stop conditions:

- Test 2 or 3 finds a wrong value that no rule like those in section 5 can exclude: ship `--trace` alone.
- The real stepping build takes more than twice as long as `ichor run` does today on the programs of section 6: look at saved states before going on.

## 10. Order of work

1. Done 2026-12-27: counter, frames, `--trace`; test 1 (`node tests/step.mjs`).
2. Done 2026-12-27: descriptions and `--step` with `back`, `next`, `up`, `down`, `go`, `show`, `where`, `output`; tests 2 and 3.
3. Done 2026-12-27: `last`; test 4, and test 5 but for the programs by somebody else. **With this the goal is reached for programs without tasks.**
4. Done 2026-12-27: tasks; tests 1 to 4 also for each task of a program.

`SPEC.md` §13, `docs/cli.md` and a recipe change with each stage. The generated code is in a file of its own (`src/emit_step.ts`), and so is the runtime part
(`runtime/ic_step.c`), linked only into stepping builds.
