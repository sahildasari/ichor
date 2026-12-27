# Command line

| Command | What it does |
|---|---|
| `ichor run FILE [-- ARGS]` | compile and run; everything after `--` goes to the program |
| `ichor run FILE --record REC [-- ARGS]` | the same, and record what the program is given ([more](#recording-and-replaying-a-run)) |
| `ichor replay FILE REC [--trace[=N]]` | run the program again with everything as it was recorded, and list what led to its end ([more](#what-happened-before-the-end)) |
| `ichor replay FILE REC --step` | run it again, then go backward from its end and look at the variables ([more](#go-back-from-the-end)) |
| `ichor build FILE [-o OUT] [--release] [--recordable]` | produce an executable |
| `ichor check FILE` | check types, ownership and errors without building |
| `ichor fix FILE [--write]` | show the changes that the errors suggest, or make them ([more](#fixing-errors)) |
| `ichor test [FILE\|DIR] [-k TEXT]` | run the `test` and `prop` blocks of a file, or of every `.ic` file below a directory |
| `ichor audit FILE [--allow LIST]` | list what the program can reach outside itself: files, the network, the clock, the environment, randomness, the console ([more](#auditing-a-program)) |
| `ichor add ADDRESS [--rev TAG] [--allow LIST]` | use a package from a Git repository. Shows what it can reach and asks ([packages](packages.md)). The only command that goes online |
| `ichor add [NAME]` | update a package to its newest version, or download the ones in `ichor.lock` |
| `ichor explain CODE` | what an error such as `E0401` means, with an example and the usual fix |
| `ichor emit-c FILE [--test]` | print the generated C |
| `ichor parse FILE` | print the syntax tree as JSON |
| `ichor lsp [FILE]` | language server for editors: errors as you type, quick fixes, hover, go to definition, completion |
| `ichor --version`, `ichor help` | |

## Options

| Option | For | Meaning |
|---|---|---|
| `--release` | `build`, `run`, `test` | optimise: `gcc -O3` with link-time optimisation. Slower to build. Checks stay on |
| `--write` | `fix` | change the file instead of only showing the changes |
| `--recordable` | `build` | an executable that records when `ICHOR_RECORD=REC` is set |
| `--trace`, `--trace=N` | `replay` | then list the last 200 (or `N`) calls and answers from outside |
| `--step` | `replay` | then read commands that go to other steps and show variables |
| `--rev TAG` | `add` | this tag or full commit instead of the newest version |
| `--allow LIST` | `audit`, `add` | what may be reached, such as `Console,Fs.read` |
| `-o OUT` | `build` | where to put the executable |
| `-k TEXT` | `test` | only the tests whose name contains `TEXT` |
| `--cases N` | `test` | how many inputs each `prop` tries |
| `--seed N` | `test` | repeat a run of the property tests; a failure prints its seed |

## Fixing errors

Where an error has one clear answer, `ichor fix` can make the change. It only shows them at first:

```
$ ichor fix sum.ic
sum.ic:3
  -     println(totl)
  +     println(total)
1 change, not written yet: ichor fix sum.ic --write
```

It corrects misspelled names, replaces names from other languages (`String` by `str`, `Vec` by `List`), and adds a
missing `()`, `deriving` or `import std.json`. The program is checked again after each change. If one leads to a new
error it is not made, and you see the reason:

```
not done: sum.ic:4:13: Change `size` to `seize`
  it would lead to E0301: type mismatch: expected `str`, found `{integer}`
```

Read the changes before you write them. The closest name is a guess, and a program that compiles can still do the
wrong thing. Some changes are always left to you: `.clone()` costs a copy, `uses` grants a permission, and
`deriving Copy` changes what passing a value means. A file that does not parse is not changed, and
neither is any other file of the program.

The exit status is 0 if no error is left, or would be left with `--write`, and 1 otherwise.

## Auditing a program

A function that reaches a file, the clock or anything else outside the program has to say so
([capabilities](capabilities.md)). `ichor audit` follows those declarations from `main` and lists
every place that can reach something, with the functions on the way:

```
$ ichor audit examples/word_freq.ic
Console
  print    1 place
  println  1 place

Env
  get "WORDS_FILE"  examples/word_freq.ic:100  main

Fs
  read (computed)  examples/word_freq.ic:101  main

Not used: Clock, Random, Net
```

A path, name or address written in the source is shown, and an address with parts filled in as
`"https://a.test/{..}"`; `(computed)` means it is only known when the
program runs. A test double installed with `with` is not an access. The report may list something
that never happens, such as a branch that is never taken, but it misses nothing that goes through
a capability. There is no other way to reach files, the network, the time, the environment or a random number generator.
Four things are outside it: `dbg` and panics write to standard error, a hash from `Hasher` differs
from run to run, and any program can use memory, processor time and threads.

`--allow` turns the report into a check, for example in continuous integration. It fails when the
program can reach anything that is not on the list:

```sh
ichor audit main.ic --allow Console,Fs.read
```

For a file without a `main` the report covers what any of its functions can reach.

## Recording and replaying a run

What a program does depends only on its source and on what it is given: input, files, arguments,
environment variables, answers from the network, the time, random numbers. `--record` keeps all of that in a file, in the
order the program asked for it. `ichor replay` runs the program again and gives it the same
answers, so a failure that happens once in a while happens every time:

```
$ printf 'Ana\nBo\n' | ichor run draw.ic --record crash.rec
panic: index out of range: the index is 2 but the length is 2
  at draw.ic:3
$ ichor replay draw.ic crash.rec
panic: index out of range: the index is 2 but the length is 2
  at draw.ic:3
```

A replay touches nothing outside the program. Files are not read, written or removed, no request is sent, and
`Clock.sleep` returns at once. The program prints as usual.

The source may change between recording and replay, as long as the program still asks for the same
things in the same order. So you can add `dbg` lines, or fix the bug and check the fix against the
run that failed. When the program asks for something else, the replay stops with status 71 and
shows both calls. [Recipes](recipes.md#reproduce-a-crash) has the whole example.

- The recording is complete up to the last call even if the program is killed.
- For a program that runs somewhere else, build it with `--recordable` and set
  `ICHOR_RECORD=crash.rec` there. The recording it leaves can be replayed from the source. Without
  the variable such a program runs as usual; without `--recordable` the recorder is not in the
  executable at all.
- A recording contains the text of every file and variable the program read, the address of every
  request and the whole response. That can include passwords and tokens. Look at what it is before you give it to someone. It is created readable by its owner only.
- Recording a program that does little but read costs time: 5 million lines of input took 0.31 s
  instead of 0.17 s on the machine described in [performance](performance.md).

### What happened before the end

With `--trace` the replay ends with a list of what led there: every call of one of the program's functions, with the line it was
called from, and every answer from outside.

```
$ ichor replay shop.ic shop.rec --trace
panic: division by zero
  at shop.ic:13
trace:
     1  main
     2    Console.read_line -> "tea 300 20"
     4    parse (shop.ic:22)
     8    Console.read_line -> "rice 450 1O"
    10    parse (shop.ic:22)
    15    Console.read_line -> "salt 90 3"
    17    parse (shop.ic:22)
    21    Console.read_line -> None
    23    cheapest (shop.ic:24)
    29  panic: division by zero, at shop.ic:13
```

A call is indented below the function that made it. The number in front counts steps: roughly, the statements and conditions that ran up to there. It is the same in every
replay. The program is in [Recipes](recipes.md#see-what-led-to-a-crash).

- The last 200 lines are shown, or as many as `--trace=N` says. Texts are cut after 60 characters.
- Calls of the standard library are not listed. A function that it calls back is, below the function that called the library.
- If the recorded program hung, press Ctrl-C during the replay. The trace then ends where it was.
- The trace can show input, paths, variables of the environment and answers from the network. Look at it before you post it somewhere.
- If the program starts tasks, the calls are those of the task that ended it. Each of the others gets one line above ([an example](#find-out-what-a-task-was-given)).
- `--trace` compiles the program in its own way, so it does not go with `--release`. A stack overflow can come at another depth
  than in the recorded run.

### Go back from the end

With `--step` the replay does not end with the program. It shows the last step and the variables there, and waits for commands:

```
$ ichor replay shop.ic shop.rec --step
panic: division by zero
  at shop.ic:13
step 29, cheapest, called from main at shop.ic:24
  13 |         let each = item.price / item.pack
  item = Item { name: "rice", price: 450, pack: 0 }
  best = 15
  items = [Item { name: "tea", price: 300, pack: 20 }, Item { name: "rice", .. }, ..] (3)
>
```

A step shows the values from before its line ran. The numbers are those of `--trace`. [Recipes](recipes.md#see-what-led-to-a-crash) has the program and a whole session.

| Command | Short | |
|---|---|---|
| `back`, `next` | `b`, `n` | the step before or after in this function. Calls that it makes are passed over |
| `back in`, `next in` | `bi`, `ni` | the step before or after in any function |
| `up`, `down` | `u`, `d` | the variables of the caller, or of the function it called |
| `go N` | `g N` | go to step `N` |
| `last PLACE` | `l PLACE` | go back to the step that last changed a value, whichever function did it |
| `show PLACE` | `s PLACE` | print a value in full: `x`, `p.name`, `xs[3]`, `m["key"]`, and `shape.0` for the first value in an enum's variant |
| `where` | `w` | list the calls that led here |
| `output` | `o` | print what the program had printed by now |
| `task`, `task N` | `t`, `t N` | list the tasks of the program, or [go to one of them](#find-out-what-a-task-was-given) |
| `quit` | `q` | end, with status 0 |

An empty line repeats the last command, and `help` lists them all.

- Each command runs the program again from the start, up to the step it asks for. So a command takes about as long as the program needs to get there.
  Files, the network and other programs are not touched.
- No command can change a variable or call a function. Printing a value does not call its `Show` either, also not one that you wrote: you see the fields as they are.
- `<moved>` is a variable whose value was given away. `<in use>` is one that the library is working on at that moment: a list while its
  `sort_by` calls your closure, a map in `update`. `<function>` and `<channel>` have nothing to show.
- `last` takes the same places as `show`. It finds changes through `inout` too. A place that did not exist, or whose value was moved away, counts as different, so
  `last xs[3]` also finds the step that added the element. If a parameter has not changed since the call, `last` says who called: go on there with `up`.
- `last` compares the value at every step of the function, first at the 1000 steps before this one, then further back. For a long
  list that changed long ago this is slow. An element of it, `last xs[3]`, is fast. A value nested more than 10000 levels deep, like a long linked list, is not compared.
- Variables are cut after 60 characters. `show` prints up to 1 MB.
- Ctrl-C stops a command that takes too long. If the recorded program hung, press it during the first run: the session starts where it was.
- The session can show input, paths, variables of the environment and answers from the network. Look at it before you post it somewhere.
- `--step` does not go with `--trace` or `--release`.

### Programs with tasks

The result of a program with tasks can also depend on which task is faster. The recording keeps the
order in which they used what they share: channels, `Mutex`, `Atomic`, handlers, output and so on. On replay each task waits for
its turn in that order. So a failure that needs an unlucky moment fails the same way in every replay.

This program is wrong. Both tasks may read the balance before either of them writes it:

```ichor
fn withdraw(balance: Atomic, amount: i64) uses Console {
    let before = balance.load()
    println("found {before}")
    balance.store(before - amount)
}

fn main() {
    let balance = Atomic.new(100)
    group {
        spawn withdraw(balance, 30)
        spawn withdraw(balance, 50)
    }
    assert(balance.load() == 20)
}
```

Record until a run fails, then replay that one as often as you like:

```sh
while ichor run bank.ic --record bad.rec; do :; done
ichor replay bank.ic bad.rec
```

- After a change to the source, only output may differ. A line you added is printed as soon as its task gets there, so between lines of other
  tasks it can appear in a different place each time. If one task ended the recorded run, you may also see lines that other tasks were
  about to print.
- Any other difference stops the replay with status 71. That includes one operation on a channel, a mutex or an atomic more or less, so a fix
  for a timing bug usually cannot be checked against the recording.
- If the recorded program hung and you stopped it, the replay stops at the same point and lists what each task was waiting for.
- If the failure is a stack overflow, replay with `--release` exactly if you recorded with it. The two builds use different amounts of stack.
- Recording takes time for each operation on something shared. Programs that do real work in between hardly notice. In one that does
  little else, such an operation took up to 2.6 times as long, and about 30 times if the tasks share nothing with each other. A task that asks an `Atomic` in a
  loop writes about 14 MB per second. A replay takes longer than the run, 6 to 12 times in those programs, because tasks wait for each other.
- Recording changes the timing, so a failure can become rarer or more frequent. The program above failed in 759 of 1000 runs, and in 115 of 1000
  while it was recorded. Every replay of a failed run fails.

### Find out what a task was given

In this program one task divides what another one read:

```ichor
struct Order { item: str, boxes: i64, people: i64 } deriving Show

fn share(orders: Channel<Order>, shares: Channel<i64>) {
    for order in orders {
        let each = order.boxes / order.people
        shares.send(each) else {}
    }
}

fn read(line: str) -> Order {
    let parts = line.split(" ")
    let boxes = i64.parse(parts[1]) catch { _ => 0 }
    let people = i64.parse(parts[2]) catch { _ => 0 }
    Order { item: parts[0].clone(), boxes: boxes, people: people }
}

fn main() {
    let orders: Channel<Order> = Channel.new(1)
    let shares: Channel<i64> = Channel.new(1)
    group {
        spawn share(orders, shares)
        for line in ["tea 12 4", "rice 9 3", "salt 5 O"] {
            orders.send(read(line)) else {}
            println("{line}: {shares.recv() else 0} each")
        }
        orders.close()
    }
}
```

```
$ ichor run share.ic --record share.rec
tea 12 4: 3 each
rice 9 3: 3 each
panic: division by zero
  at share.ic:5
```

`--trace` lists the calls of the task that ended the program, and where the others were:

```
$ ichor replay share.ic share.rec --trace
tea 12 4: 3 each
rice 9 3: 3 each
panic: division by zero
  at share.ic:5
other tasks, at their last recorded event:
  main: step 24, main (share.ic:23)
trace of task 1, started in main (share.ic:21):
     1  task in main
     2    share (share.ic:21)
    10  panic: division by zero, at share.ic:5
```

`--step` starts in that task. The order came through a channel, so `task main` goes to the task that sent it:

```
$ ichor replay share.ic share.rec --step
tea 12 4: 3 each
rice 9 3: 3 each
panic: division by zero
  at share.ic:5
task 1, step 10, share, called from task in main at share.ic:21
   5 |         let each = order.boxes / order.people
  order = Order { item: "salt", boxes: 5, people: 0 }
  shares = <channel>
  orders = <channel>
> task
  main: 24 steps, in main at share.ic:23
* task 1: 10 steps, in share at share.ic:5, where the run ends; started in main at share.ic:21
> task main
main, step 24, read, called from main at share.ic:23
  14 |     Order { item: parts[0].clone(), boxes: boxes, people: people }
  people = 0
  boxes = 5
  parts = ["salt", "5", "O"]
  line = "salt 5 O"
> quit
```

`people` is 0 because the line ends in the letter `O`.

- Tasks are numbered in the order they were started, and `main` is task 0. The numbers are the same in every replay.
- Each task counts its own steps. No order is known between a step of one task and a step of another, except through what they share.
- `task N` goes to the step where you last were in that task. The first time, that is its last step that is certain.
- The recording says nothing about what a task did after it last used something shared. So its later steps are not offered, unless it had ended or it ended the program.
- The step at the closing `}` of a `group` waits for the tasks.
- While tasks run, a handler that they can use shows `<in use>` in the function that installed it. What is in a channel, a `Mutex` or an `Atomic` is never shown.
- `output` prints what is certain to come before the next thing that the task shares.

## The language server

`ichor lsp` speaks the Language Server Protocol over standard input and output — the
protocol editors use. It is not meant to be run by hand; the VS Code extension in
[`editors/vscode/`](../editors/README.md) starts it. What it does:

- checks every open `.ic` file like `ichor check` does, including text you have not saved,
  and reports the same diagnostics;
- quick fixes offer the changes that [`ichor fix`](#fixing-errors) would try, one at a time;
- hover shows a signature or a type; go to definition jumps to the declaration;
- completion offers names in scope, fields and methods (triggered by `.`);
- it survives half-typed code: a file that does not parse gets a diagnostic, and the
  server answers again as soon as the text checks.

An optional argument is checked as an extra entry file, as if it were open in the editor.

## Exit status

| Status | Meaning |
|---|---|
| `0` | success |
| `1` | compile errors, a failing test, or an error that escaped `main` |
| `2` | wrong use of the `ichor` command |
| `70` | the program panicked |
| `71` | a replay stopped because the program asked for something that was not recorded |
| `101` | an internal error of the compiler: please report it |
| `128 + n` | the program was killed by signal `n` |
| other | the program called `exit` with it |

## Environment

| Variable | Meaning |
|---|---|
| `ICHOR_CC`, `CC` | the C compiler, tried in this order; the default is `cc`. Only gcc 13 is tested |
| `ICHOR_CACHE_DIR` | where compiled pieces are kept; the default is `.ichor-cache/` in the checkout, or the system's temporary directory if that is not writable |
| `ICHOR_RECORD` | read by programs built with `--recordable`: the file to record to |
| `ICHOR_SANITIZE=1` | build with gcc's AddressSanitizer and UndefinedBehaviorSanitizer, for finding bugs in the compiler itself |
| `ICHOR_SANITIZE=thread` | the same with ThreadSanitizer |

The cache can be deleted at any time. The compiler never uses the network.

Programs that use `Net` also read `SSL_CERT_FILE` (certificate authorities to trust instead of the
system's) and the proxy variables `http_proxy`, `https_proxy`, `all_proxy` and `no_proxy`.

## Reading an error

```
error[E0401]: use of moved value `name`
  --> path/file.ic:12:9
   |
12 |     println(name)
   |             ^^^^ moved on line 11
```

The code in brackets leads to a page entry with an example and a fix:
[diagnostics](diagnostics.md).
