# Plan: what to build next

Nine additions in order of importance, written 2026-12-27 against version 1.1.0. Nothing here
exists yet unless it says "done" or "today". Each item gives the goal, where the code stands, the steps, and
the test that proves it is finished.

| # | Item | Size | Needs first |
|---|---|---|---|
| 1 | [Small gaps](#1-small-gaps) | done | |
| 2 | [Try it in the browser](#2-try-it-in-the-browser) | **done 2026-12-28** | |
| 3 | [Networking as a permission](#3-networking-as-a-permission) | done | |
| 4 | [Packages with permissions](#4-packages-with-permissions) | done | |
| 5 | [Automatic JSON](#5-automatic-json) | done | |
| 6 | [`ichor fix`](#6-ichor-fix) | done | |
| 7 | [Replay for programs with tasks](#7-replay-for-programs-with-tasks) | **done 2026-12-27** | |
| 8 | [Step backward through a crash](#8-step-backward-through-a-crash) | **done 2026-12-27** | |
| 9 | [Calling C libraries](#9-calling-c-libraries) | **rejected 2026-12-27** | |

## Decisions for the owner

- **A. Network access. Decided 2026-12-27:** a program goes online only through `Net`; `build`, `run`,
  `check` and `test` never go online to compile or check.
  One command of the compiler does: `ichor add`, to download packages.
- **B. Whole numbers in JSON. Decided 2026-12-27:** `std.json` keeps them exact, as `Int(i64)`, and as
  `Big(u64)` above the largest `i64`.
- **C. C code. Decided 2026-12-27:** no. Ichor programs cannot call C libraries, so the memory safety
  guarantee has no exception for them. Item 9 is not built.

## 1. Small gaps

**Done 2026-12-27.** `examples/hunt` uses all three.

- `char.try(n) -> char?` for any integer; the `E0310` message suggests it (`SPEC.md` §2).
- `Fs.is_dir(path)`, which follows symbolic links, and `Fs.is_link(path)`, which does not. Both are
  recorded and replayed. Every `impl Fs` written before this needs the two methods (`E0601` until then).
- A closure bound with `let` that is only called or lent borrows what it could not move (`SPEC.md` §10).

**Left over:** `Fs` cannot create a directory or rename a file. Adding either breaks every `impl Fs`
again, so do it before launch or not at all. `MemFs` has only files, so decide first what an empty
directory is there.

## 2. Try it in the browser

**Goal:** someone edits Ichor on the website and sees its errors without installing anything.

**Done 2026-12-27, steps 1 to 3.** `site/dist/play/` checks programs as they are typed, with the
compiler's own front end in a worker. File access is in `src/files.ts`, which the site replaces with
files in memory. `node tests/browser.mjs` lets both check every program under `tests/`, `examples/` and
`exercises/` and compares the whole text of the messages. Tried in Chromium only, not in Firefox or
Safari. A browser's small stack cannot check a sum of 3000 terms; the page says so.

**Done 2026-12-28: running programs.** The page makes JavaScript of the checked program (`src/emit_js*.ts`,
`runtime/js/rt.js`) and runs it in a sandbox: a frame with an origin of its own whose content policy forbids every
request, and in it a worker that can be stopped. No server, nothing to download beyond the page.

- It is a second implementation, so `node tests/js.mjs` runs the test programs, the examples and the solutions of the
  exercises through it and expects what the compiled ones give: the same for 825 of 846. The other 21 use `prop` (18),
  need the network or a real disk, or overflow a stack that is larger here.
- `node tests/play.mjs` uses the page in Chromium: examples, typed input, endless loops, output and memory, and
  twelve attempts to get out of the sandbox. Not tried in Firefox or Safari.
- Known gap: a program whose many small lists fill several gigabytes can end the whole tab where the browser does not
  give the frame a process of its own. The text is kept and is there again after a reload.

**Left, if people ask:** `prop` tests, programs of several files, reading files that the visitor gives.

## 3. Networking as a permission

**Done 2026-12-27.** `SPEC.md` §9 describes `Net`, `examples/newest.ic` uses it.

- One HTTP request and its response: `Net.get(url)`, `Net.send(url, request)`. `FakeNet` for tests.
- HTTPS is done by the system's `libcurl`, loaded at the first request (`runtime/ic_net.c`). Nothing is
  linked, so a program without requests does not need it.
- Every request has a time limit, and cancelling a task ends its request.
- Requests are recorded and replayed. `ichor audit` shows the address, also when parts of it are filled in.
- `std.url` encodes text for an address.

**Left over:** responses that are not UTF-8 text (images, archives) are an error, because `str` is the only
body type. No servers, no raw sockets, no streaming. A connection is not reused by the next request.

## 4. Packages with permissions

**Done 2026-12-27.** `SPEC.md` §4 "Packages" and `docs/packages.md` describe it, `tests/cli/packages.mjs` tests it.

- `ichor add ADDRESS` fetches a package from a Git repository, shows what it can reach, and asks. It runs
  none of the package's code.
- `ichor.toml` lists the packages and what each may reach. `ichor.lock` has commits and hashes. The
  permissions are only in `ichor.toml`: a second copy in the lock file could only disagree.
- Every compilation checks the hashes and what each package reaches. Anything extra is `E0513`, which
  names the package, the permission and the function.
- `ichor audit` works on a file without `main`.

**Left over:** no registry (it needs hosting, accounts and moderation, so wait until there are packages for it),
no version ranges, no packages from a local directory, no renaming. A permission says which method, not which file or address.

## 5. Automatic JSON

**Done 2026-12-27.** `SPEC.md` §12 has the format, `tests/itest/json/derive.ic` the property test that
encodes and decodes random values of derived types.

- `json.encode(value)` and `json.decode<T>(text)` for every type that says `deriving Json`, and for the
  built-in types.
- The derive writes an ordinary `impl` in Ichor (`src/derive_json.ts`), which is checked like one written by
  hand, instead of C code beside the other derives.
- Errors name the place: `users[3].age: expected a whole number, found a string`.

**Left over:** no renaming of members, no default for a missing member other than `None`, no error for
unknown members, no indented output, no tuples above three.

## 6. `ichor fix`

**Done 2026-12-27.** `ichor fix FILE [--write]` (`SPEC.md` §13, `src/fix.ts`), and the same changes as quick
fixes in the editor. `tests/cli/fix.mjs` has each kind before and after, with a second run that changes nothing.

- It corrects misspelled names and names from other languages, and adds a missing `()`, `deriving` or
  `import std.json`.
- After each change the program is checked again. One that leads to a new error is not made, and the reason is
  shown.
- `.clone()`, `uses` and `deriving Copy` are never added: the first can hide a cost, the second grants a
  permission, the third changes what passing a value means.

**Left over:** no change to a file that does not parse, or to a module that the file imports.

## 7. Replay for programs with tasks

**Goal:** a bug that depends on timing happens again every time you replay it.

**Before:** `--record`, `replay` and `--recordable` rejected programs that start tasks.

**Idea to test:** tasks share data only through channels, `Mutex`, `Atomic` and handlers. Recording the
order of those operations, and enforcing it on replay, should be enough. This is not proven.

1. Done 2026-12-27: [the design](design/replay-tasks.md), with every operation whose order matters, the argument
   for exactness, the tests and when to stop.
2. Done 2026-12-27: a prototype for channels, `node tests/replay.mjs`. Every replay was exact; `parallel_wc` takes
   1.3 to 1.4 times as long while recorded, tasks that share nothing about 30 times
   ([result](design/replay-tasks.md#9-the-prototype-result)).
3. Continue only if the result is exact. A replay that is usually right is worse than none.
4. One kind at a time. Done 2026-12-27: `first`, `gather` and `cancelled()`, also exact
   ([result](design/replay-tasks.md#10-first-gather-and-cancelled-result)); then host calls and `Random`, also exact
   ([result](design/replay-tasks.md#11-host-calls-and-random-result)); then `Mutex`,
   handlers and `Atomic`, also exact ([result](design/replay-tasks.md#12-mutex-handlers-and-atomic-result)).
5. Done 2026-12-27: `ichor` records and replays such programs. The file has a new magic number, output may change when the source
   did, and a replay stops instead of waiting forever ([result](design/replay-tasks.md#13-in-ichor-result)).

**Done when:** a program that fails now and then fails identically on 1000 replays of one recording.

## 8. Step backward through a crash

**Goal:** open a recording and walk back to where a value went wrong.

**Today:** a recording holds what the outside world answered, not the program's variables. Going back
therefore means running again from the start and stopping earlier.

1. Done 2026-12-27: [the design](design/step-back.md): what counts as a step, how variables are shown, tests and when to stop.
   A probe suggests that running again is fast enough, without saved states.
2. Done 2026-12-27: `ichor replay --trace` lists the functions entered and each answer from outside, up to
   the crash.
3. Done 2026-12-27: `ichor replay --step` goes back and forward from the end and shows the variables of every caller.
4. Done 2026-12-27: `last x` in `--step` goes to the step that last changed `x`.
5. Done 2026-12-27: all of it for programs with tasks. Still open: three programs with planted mistakes by somebody who does not know the code, and saved states, only if long recordings turn out to be too slow.

**Done when:** a crash caused by a value set much earlier can be traced to that line from the recording
alone.

## 9. Calling C libraries

**Rejected 2026-12-27** (decision C). Kept here as a record of what it would have taken.

**Goal:** use existing graphics, database and game libraries.

**Today:** not possible, which is also why the safety promises hold everywhere.

1. Settle decision C, then write the design: which types may cross, who frees memory, and what happens
   if C keeps a pointer.
2. Require a separate permission that `ichor audit` always shows. C code can reach files and the
   network without the audit seeing it, so the report must say that its answer no longer covers
   everything.
3. Reject recording for these programs, since C can get answers that the recorder never sees.
4. Packages from item 4 that use C need that permission granted by name.

**Done when:** a small wrapper around one real library works, and `ichor audit` flags every program
that uses it.

## For every item

- `SPEC.md` changes first, then tests, then code.
- `npx tsc --noEmit && node tests/run.mjs` passes, plus `--asan` after touching `runtime/` or
  `src/emit*`, and `--tsan conc` after touching tasks.
- The docs, `ichor --help` and the editor support cover it in the same change.
- The website and README mention it only once a test shows it working.
