# Design: recording and replaying programs with tasks

Written 2026-12-27 for item 7 of [`PLAN.md`](../PLAN.md), and built the same day: `ichor` records and replays programs with
tasks (`SPEC.md` §13). Sections 1 to 8 are the design as it was written, sections 9 to 13 say what came out and what differed.

**Goal:** a program that fails now and then because of timing fails identically on every replay of one
recording: same standard output, same standard error, same exit status.

**In short:** the recording gets one list of everything that tasks do to each other, in the order it
happened. On replay every task waits for its turn in that list. The argument that this is exact is in
[section 3](#3-why-this-should-be-exact), and [section 8](#8-prototype-and-when-to-stop) says how to test it and
when to give up.

## 1. What can differ between two runs

Without tasks a program depends only on its source and on what the host answers, and the recorder already
keeps every answer. Tasks add one thing: the order in which they touch what they share. A task cannot change what it
captured (`SPEC.md` §11), so this is the complete list of what they share:

| Shared | Why order matters | Handled by |
|---|---|---|
| `Channel` | who receives which element, who gets `Closed`, what `try_recv` finds | event |
| `Mutex` | who gets the lock next | event |
| `Atomic` | which value a `load` sees, what `add` returns | event |
| handler installed with `with` | calls take turns, and it may keep state | event |
| `Random` | all tasks draw from one generator | event |
| standard output, standard error | the order of lines | event |
| host answers | which task read which input line, what time it was | event with the answer, as today |
| end of a `first` or failed `gather` element | the first one decides the result | event |
| cancellation | when a task notices it | event at the task that notices |
| `spawn` | gives tasks their numbers | event |
| panic, `exit`, stack overflow | how far the other tasks got | last event of the recording |

Shared too, but a program cannot see it, so it is not recorded:

- **Which task drops the last handle of a channel.** Ichor has no user code in destructors, and dropping a
  channel does not close it.
- **Addresses and the memory pools.** No value shows its address, and hashing uses the recorded key.
- **The order in which a `group` joins its tasks.** The owner does nothing else until all are done.
- **Which waiting task the runtime wakes.** Only the task that then completes the operation counts.
- **Sleeping.** What a program sees of it is the clock, and clock answers are recorded.

If a later feature adds shared state, it must be added to one of these lists before programs that use it can be recorded.

## 2. What is recorded

### One order for everything

All events go into one list, under one lock, the **order lock**. An order per channel or per mutex would let
unrelated tasks run without waiting for each other. But then the lists have to be shown to fit together, and
objects need names that are the same in every run. One list needs neither, because at its turn a task simply performs its next
operation on whatever object it has. Start with this and split it only if the measurements demand it.

### Rule 1: the event and its effect are one step

If the list says A before B, then A happened before B wherever the two could affect each other.

- **Channel, atomic, output, `Random`, end of an element:** the operation is done while holding the order lock.
  A channel operation takes the channel's lock first, then the order lock, never the other way round. A blocked `send` or
  `recv` writes nothing until it completes.
- **Mutex and handler lock:** the task acquires the lock as usual, then writes the event while it holds it. The
  next owner can only acquire it, and write its event, after the release. The release itself needs no event.
- **Host calls:** `Net.send` can take seconds, so it runs without the order lock, and the event is written
  when the answer is there. A replay does not repeat the effect, so only the answer must be right.

### Rule 2: writing an event never depends on the outcome

On replay a task must know whether to wait for its turn before it knows the result. So every `first` element writes an
event when it ends, not only the winner, and `try_recv` writes one when it finds nothing.

Cancellation is the one exception. A loop may ask `cancelled()` millions of times, and only the first `true`
matters:

- `cancelled()` counts its calls per task and writes one event at the first `true`, with that count. A
  replay reads these counts before it starts, at most one per task. Every earlier call answers `false` without
  waiting, every later one `true`.
- A `send` or `recv` that ends because of cancellation writes an event of its own kind. The replay raises `Closed`
  there without looking at the channel.
- A replay does not deliver cancellation at all. What a task noticed is in the recording.

So the moment of `cancel` itself needs no event, and neither do groups that start out cancelled.

### Rule 3: the end is an event

A panic, `exit` or stack overflow takes the order lock, writes the last event, prints its message and
**never releases the lock**. From then on no other task can print or change anything. Without this, a few more
lines of another task may or may not appear before the process ends.

- A stack overflow is handled in a signal handler, so the order lock must be usable there. A pthread mutex is not.
  It also has to notice that this very thread holds it, in which case the unfinished event is discarded.
- `ic_rt.c` and `ic_mem.c` have paths that call `exit(70)` directly. They all have to go through one function.

### When nothing is written

While no task is alive, `main` is alone and its order is fixed, so only host answers are written, as today.
The runtime already counts live tasks (`ic_task_live`). Only `main` can see zero, and it sees it at the same
points in every run.

### File format

The events of today stay as they are. New ones:

| Tag | Fields | Event |
|---|---|---|
| `@` | task | the following events belong to this task |
| `t` | | `spawn`; the new task gets the next number |
| `s` `r` `y` `c` | | `send`, `recv`, `try_recv`, `close` |
| `z` | | a `send` or `recv` ended by cancellation |
| `m` `h` | | mutex acquired, handler lock acquired |
| `a` | | atomic operation |
| `u` | | draw from `Random`; the first of all is `S` with the seed instead |
| `o` | | output |
| `e` | | an element of `first` ended, or one of `gather` failed |
| `q` | count | `cancelled()` answered `true` for the first time |
| `X` | kind | panic, `exit`, stack overflow or the normal end of `main`; always last |

`main` is task 0, and `spawn` numbers the others in the order of the list, so numbers are the same on replay. An
event takes one byte, plus two or more when the task changes. The magic becomes `ICHREC2`; a program without tasks
writes the same events as before, and `ICHREC1` files can still be replayed.

## 3. Why this should be exact

Claim: if the source, compiler and build flags are the same and the recording ends with `X`, a replay gives the same output and exit status.

1. Between two events a task uses only its own variables, frozen captures and constants. So what it does up to its next event
   depends only on its state after the previous one.
2. The result of an event depends on the task's state, on the shared state, and for host calls and
   cancellation on what the recording says.
3. By rule 1 the shared state at an event is what the events before it in the list made of it.
4. By rule 2 the replay performs the same events in the same order.

By induction over the list every event has the same result, every task is in the same state after it, and the output, itself a
series of events, is the same. By rule 3 the list has a definite end.

Step 1 carries the weight. It holds only if the table in section 1 is complete, and that is a claim about the runtime and
the compiler, not about this text. It is what the tests in section 8 try to break.

**Can a replay get stuck?** Not with an unchanged program. The task whose turn it is can always go on: a `recv`
finds its element, because the `send` came earlier in the list. A mutex may still be held, but its owner has no event
left before the release, or that event would come first in the list.

## 4. Replay

- A task that reaches an event waits until the next event in the list is its own, checks that the kind matches, performs it,
  and wakes the task that comes next. Each task sleeps on its own condition variable, so only one wakes up.
- Channels never block on replay. If it is a `recv`'s turn and the channel is empty, the program has diverged.
- `Clock.sleep` returns at once.
- If another task wrote `X`, a task without further events waits until that task ends the process.
- A stack overflow in a task that has not reached its turn waits too, inside the signal handler.

## 5. When the program does something else

- **Unchanged source** (the recording holds a hash): any mismatch is an error in Ichor. The replay stops with status 71
  and says so.
- **Changed source:** adding `dbg` and replaying again is the main use of a recording, so output must not count as a
  mismatch. An output call without an event in the recording prints at once, and a recorded one that no longer happens is
  skipped. Lines added this way may appear in a different place each time, relative to other tasks. Any other
  difference stops the replay with status 71 once the task's turn comes, and shows both operations.
- **Nobody can move:** a changed program can leave every task waiting for a turn, a lock or a `group`. The runtime counts tasks that can
  run, and at zero it stops with status 71 instead of hanging.
- **The recording ends without `X`** (`kill -9`, Ctrl-C, full disk): the replay runs up to there and stops with status 71
  and a message without a task name, because which task gets there first is not fixed.
- **A program that hung** and was killed: same as above. The message then lists what each task waits for, sorted by
  task number, once no task can run.

## 6. What it does not cover

- **Running out of memory, or failing to start a thread.** These depend on the machine. The recording says that it happened, and a
  replay on which it does not happen stops with status 71 instead of going on.
- **Stack overflow in another build.** Frame sizes differ between a normal and a `--release` build, so replay with the
  one that was recorded. The recording should store which it was.
- **Bugs that recording hides.** Taking turns changes the timing, so a rare failure may become rarer or more frequent while it is
  recorded. What is recorded replays exactly; that it gets recorded is not promised.
- **`ichor test`,** as today.
- **C libraries** (item 9): they can share state the recorder never sees.

## 7. Cost

Two small C programs show the order of magnitude. They are not the runtime. Measured 2026-12-27 on the 4 core
cloud machine used for development, not on the one in `docs/performance.md`:

| | |
|---|---|
| lock, add to a counter, write the event, unlock: 1 thread | 14 ns |
| the same, 2 threads without other work | 73 to 82 ns |
| the same, 4 threads without other work | 53 to 58 ns |
| replay, when the turn changes to another thread at every event | 11 µs |

For comparison, without recording, with two tasks in a `--release` build: one `Atomic.add` 37 to 44 ns, one `send` or
`recv` 79 to 95 ns.

- **Recording:** programs that do real work between events should hardly notice. A program that does nothing but channel operations may take
  about twice as long, and unrelated channels now compete for one lock.
- **Size:** a task that spins on `Atomic.load` writes an event each time, millions per second. If that matters, repeated loads of
  one task can be counted instead.
- **Replay** can be slower than the original: a million changes of turn take about 11 seconds.
- **Not recording:** an ordinary build must not change at all. As now, the recorder is compiled in only with
  `IC_RECORDABLE`, which would then also apply to `ic_task`, `ic_conc`, `ic_rt` and `ic_mem`.

## 8. Prototype and when to stop

**First, a fix that is needed anyway (done).** `println` writes the text and the newline in two steps, and another task can get in
between. Three tasks printing 200,000 lines each left 6,392 of 600,000 lines glued together or empty. One output
call has to be one step.

**The prototype** covers `spawn`, the channel operations, cancellation in them, output, panic and
`exit`. It is not reachable from `ichor`; programs with `Mutex`, `Atomic`, `first`, `gather`, `cancelled()`, `Random`,
handlers of their own or host calls in tasks stay refused.

**Tests**

1. A program that panics only in some orders. Run it until it fails, then replay that recording 1000 times: standard output,
   standard error and exit status must be the same bytes each time.
2. Random programs made of the covered operations, each recorded and replayed. Tasks mix every received value
   into a running checksum and print it, so that a wrong order shows.
3. Tests 1 and 2 again with random pauses before and after each event, in the recording and in the replay. Without them a
   replay could be right by luck.
4. A check that the tests can fail: with one kind of event left out on purpose, 2 and 3 must report it.
5. A recording cut off at every event must replay up to there and stop with 71, never hang.
6. All of it under `--tsan`.

**Measure** recording against not recording: `examples/parallel_wc.ic` on a larger input, a pipeline that only passes numbers on,
and four tasks that use four separate channels.

**Stop if**

- one replay of an unchanged program differs and the cause is not a plain mistake in the code. That means the table in section 1 is
  incomplete in a way this design cannot repair.
- `parallel_wc` takes more than 1.5 times as long, or the pipeline more than 4 times, and an order per object does not
  bring it below. Few would leave recording on then, and a rare bug is only caught with it on. Both limits are
  proposals.

**After that,** one kind at a time, each with tests 1 to 6: `first`, `gather` and `cancelled()`; host calls and `Random`;
`Mutex` and handlers; `Atomic`. The refusal in `ichor` goes away only when all are done, together with `SPEC.md` §13 and
the docs.

## 9. The prototype: result

This is the result for channels. Section 10 adds `first`, `gather` and `cancelled()`.

Built 2026-12-27: `runtime/ic_order.h`, "the order of tasks" in `runtime/ic_record.c`, and hooks in the runtime that
are empty in an ordinary build. Only `node tests/replay.mjs` can build a program with it.

**Exact: yes, in everything tried.**

| test | normal build | `--asan` | `--tsan` |
|---|---|---|---|
| 1. a program that failed in 83 of 200 runs: replays of one failure, half of them with pauses | 2000, all the same | 120, all the same | 120, all the same |
| 2. random programs, 3 replays each | 400, all the same | 60, all the same | 60, all the same |
| 3. the same with random pauses | 400, all the same | 60, all the same | 60, all the same |
| 4. one kind of event left out (`s r y c o`) | each noticed | each noticed | each noticed |
| 5. recordings cut at every byte | 477 cuts, each stops with 71 | 612 | 516 |

The random programs end normally, by panic, `exit`, stack overflow or an error that cancels the group. With `--tsan`
none overflows its stack: that can happen inside the sanitizer, which then waits for its own lock forever, also without
recording. `spawn` and `z` were not left out on their own.

**Cost.** `--release`, middle of 7 runs (replay: one run), 4 core cloud machine:

| | not recorded | recorded | replayed |
|---|---|---|---|
| `parallel_wc`, 400,000 lines | 0.20 s | 0.28 s, 1.3 to 1.4 times | 2.2 s |
| pipeline, 6 million channel operations | 0.43 s | 0.96 s, 2.0 to 2.4 times | 4.1 s |
| four tasks, each with a channel of its own, 16 million operations | 0.06 s | 1.7 to 1.9 s, about 30 times | 18 s |

- The first two are under the limits of 1.5 and 4. `parallel_wc` is close: without the 0.035 s in which one task
  builds the input it is about 1.5 times.
- The third has no limit in section 8, but it is the known weakness of one list for everything: tasks that never meet now
  wait for one lock. Only an order per object would fix it.
- Not recording costs nothing measurable.

**What differed from the design**

- The order lock must not spin. With a short spin the lock changed hands at nearly every event, and the third program took
  200 times as long.
- What every event writes needs a cache line of its own, apart from the mode that every task reads. That alone took
  `parallel_wc` from about 1.5 to 1.3 times.
- An output call first touches 16 KB of stack, so that a stack overflow happens before the call and not in the middle of it.

**Still open:** the recording has the same magic number as before, which must change when this ships. A replay
of a changed program can wait forever if the task whose turn it is never comes. Nothing says which tasks wait for what when the program
itself hangs.

**Verdict:** neither reason to stop applies. Go on with the next kind: `first`, `gather` and `cancelled()`.

## 10. `first`, `gather` and `cancelled()`: result

Added 2026-12-27, as sections 2 and 4 describe them. The random programs now also use `first`, `gather` with elements that
fail, and loops that ask `cancelled()` until it is true and print how often they asked.

**Exact: yes, in everything tried.**

| test | normal build | `--asan` | `--tsan` |
|---|---|---|---|
| random programs, 3 replays each | 200, all the same | 40, all the same | 40, all the same |
| the same with random pauses | 200, all the same | 40, all the same | 40, all the same |
| 70 races of `first` in one program, half of the replays with pauses | 1000 of 4 recordings, all the same | 40, all the same | |
| one kind of event left out (`s r y c o e q`) | each noticed | | |
| recordings cut at every byte | 2152 cuts of 9 recordings, each stops with 71 | | |

A missing `e` shows in few random programs, because the winner is usually far ahead. The races are there for it.

**Cost.** The three programs of section 9 cost the same as before. New is a program with four tasks that each ask
`cancelled()` 500 million times and do nothing else. One call takes about 0.4 ns in an ordinary build, 0.7 ns in one that can
record but does not, 1.1 ns while recording and 1.2 ns in a replay.

**What differed from the design**

- The normal end of `main` is an event too, once a task was ever started. Without it nobody can tell a complete recording from one that was
  cut, and then a task may ask `cancelled()` forever for an answer that is not in the file.
- For the same reason a replay reads all events before it starts, and not only the counts of `q`. A damaged event ends the recording
  there: the replay runs up to it and stops with 71.
- `first` and `gather` write the event and decide the winner in one step, but cancel the others after giving back the
  order lock. When a task notices is in the recording anyway.

**Next:** host calls and `Random`. `Net.send` also asks whether its task is cancelled, and must not count as a call of the program.

## 11. Host calls and `Random`: result

Added 2026-12-27: `Console.read_line`, `Env`, `Fs`, `Net`, `Clock.now_ms` and `Random`, in any task. The random programs
now use all of them except `Net`. Their input, files, arguments and environment are gone before the replays start.

**Exact: yes, in everything tried.**

| test | normal build | `--asan` | `--tsan` |
|---|---|---|---|
| random programs, 3 replays each | 200, all the same | 40, all the same | 30, all the same |
| the same with random pauses | 200, all the same | 40, all the same | 30, all the same |
| four tasks that make every host call but `Net`, and draw random numbers | 1000 replays, all the same | 100 | 60 |
| requests to a local server in `first` and `gather`, some cancelled while they wait | 40 replays, all the same, none asked the server | 40 | 40 |
| one kind of event left out (all of sections 9 to 11 except `t`, `z` and `N`) | each noticed | | |
| recordings cut at every byte | 1799 cuts of 3 recordings, each stops with 71 | | |

**Cost.** Four tasks that together do 2 million operations and nothing else: `Random.next_u64` takes 2.2 times as long
while recorded, `Clock.now_ms` about 25 times (0.2 µs a call). The second is the weakness of section 9 again: reading the clock needs no lock
by itself, but its event does.

**What differed from the design**

- The first draw writes the seed as its event and no `u`, because only that task's turn says who draws first.
- `Net.send` asks for cancellation without being counted as the program's `cancelled()`.

**Next:** `Mutex` and handlers.

## 12. `Mutex`, handlers and `Atomic`: result

Added 2026-12-27. With these every row of the table in section 1 is covered, and the runtime no longer refuses anything.
The random programs now also lock one mutex, call one handler and use one atomic from all tasks; some print, receive or call the handler
again while they hold a lock.

**Exact: yes, in everything tried.**

| test | normal build | `--asan` | `--tsan` |
|---|---|---|---|
| random programs, 3 replays each | 200, all the same | 40, all the same | 20, all the same |
| the same with random pauses | 200, all the same | 40, all the same | 20, all the same |
| nine tasks that fight over a mutex, a handler and an atomic | 1000 replays of 4 recordings, all the same | 40 | 20 |
| 9 programs that end while a lock is held or in the middle of an operation, 48 replays each | all the same | all the same | all the same (4 programs) |
| one kind of event left out (`m h a`, and all of the earlier ones again) | each noticed | | |
| recordings cut at every byte | 1072 cuts of 3 recordings, each stops with 71 | | |

The nine endings are panics, locking the same mutex twice, an overflow in `Atomic.add` and five stack overflows. The stack overflows are not
run with `--tsan`, for the reason in section 9.

**Cost.** Four tasks that do nothing but 2 million operations on one shared object, `--release`, middle of 7 runs (replay: one run):

| | not recorded | recorded | replayed |
|---|---|---|---|
| `Mutex.lock` | 0.19 s | 0.25 s, 1.3 times | 1.4 s |
| handler calls | 0.31 s | 0.43 s, 1.4 times | 2.3 s |
| `Atomic.add` | 0.10 s | 0.17 s, 1.7 times | 1.2 s |

`parallel_wc` and the pipeline cost what they did (1.4 and 2.2 to 2.5 times).

A task that spins on `Atomic.load` writes an event each time, as section 7 says: four tasks that take turns this way wrote 0.2 MB in
0.014 s, so about 14 MB per second.

**What differed from the design**

- The panic of `Atomic.add` comes after its event and not inside it, because the end is an event too.
- Every operation now first touches some stack, as output did already, so that a stack overflow should not fall between
  an operation and its event. No test shows that it is needed: the endings also pass without it.

**Next, before `ichor` can stop refusing such programs:** a new magic number, output that may change when the source did, and a
replay that stops instead of waiting forever when no task can go on (all in sections 2 and 5). Then `SPEC.md` §13 and the docs.

## 13. In `ichor`: result

Added 2026-12-27: `ichor run --record`, `build --recordable` and `replay` take programs with tasks. The file starts with `ICHREC2`;
an `ICHREC1` file can still be replayed.

**Changed source.** An output event now has a hash of its text (`dbg`: without the place, which moves when a line is added). Before
the replay starts, it reads what each task will do. An output call looks for its text among the outputs that the recording has before the
task's next other event. If it is there, it waits for its turn, and what lies before it is skipped. If not, it is printed at once.

**Nobody can move.** The task that has the turn and cannot use it (it waits for a lock or for a task to end) checks from time to
time whether every other task is blocked. So does everybody once the recording has ended. If so, the replay stops with 71 and lists
what each task waits for. In a changed program it first lets through an output that is in the way, or a panic or `exit` that the
recording does not have.

**Correct in everything tried, in all three builds**, after the mistake below was corrected:

| test | normal build | `--asan` | `--tsan` |
|---|---|---|---|
| messages, races of `first`, host calls | 20000 replays each, all the same | 1000 each | 400 each |
| random programs, 3 replays each, without and with pauses | 200 and 200, all the same | 40 and 40 | 20 and 20 |
| random programs that print more, or less, than the recorded ones, 6 replays each | 100, all as expected | 20 | 10 |
| 11 kinds of change to a source, 12 replays each | all as expected | the same | the same |
| 3 programs that hung and were killed, 12 replays each | each stops with 71 | the same | the same |
| recordings cut at every byte | 1044 cuts, each stops with 71 | 932 | |

**One mistake was found only by the long run.** 1 of 1000 replays of the races of `first` stopped with 71 and claimed that the next
event belonged to a task that had ended. The task that passes the turn on checks for that after passing it. By then the other one
can have used its turn and ended. Now the check also asks whether the turn is still with that task. The tests with pauses now pause at
that place too: without the correction they fail there within seconds.

**What differed from the design**

- If one task ended the recorded program, a changed one may also print what other tasks were about to print at that moment. The replay
  cannot tell that from new output. The design did not see this; the random programs showed it.
- The recording does not store whether it was a `--release` build. The header has no room for it, and it matters only for a stack
  overflow. `docs/cli.md` says to replay with the same build.
- A fix for a timing bug usually adds or removes an operation, and then the replay stops there. A recording shows such a bug; it
  rarely shows that the bug is gone.
- The first check for "nobody can move" could look at a lock just before it was given back, and then let an output through too early. One of 7 random
  programs under `--tsan` showed it. Now the check also asks whether the caller itself can go on.

**Cost.** Same programs and machine as before. `parallel_wc` is at the limit of section 8, the rest is under it:

| | recorded | replayed |
|---|---|---|
| `parallel_wc` | 1.4 to 1.5 times | 12 times |
| pipeline, 3 million messages | 2.6 times | 9 times |
| `Mutex.lock`, handler calls, `Atomic.add` | 1.4, 1.4 and 1.8 times | 7, 6 and 9 times |
