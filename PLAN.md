# Plan: what to build next

Nine additions in order of importance, written 2026-12-27 against version 1.1.0. Nothing here
exists yet unless it says "done" or "today". Each item gives the goal, where the code stands, the steps, and
the test that proves it is finished.

| # | Item | Size | Needs first |
|---|---|---|---|
| 1 | [Small gaps](#1-small-gaps) | done | |
| 2 | [Try it in the browser](#2-try-it-in-the-browser) | checking done, running programs large | people using the page |
| 3 | [Networking as a permission](#3-networking-as-a-permission) | done | |
| 4 | [Packages with permissions](#4-packages-with-permissions) | large | owner's yes to `ichor add` going online |
| 5 | [Automatic JSON](#5-automatic-json) | medium | decision B |
| 6 | [`ichor fix`](#6-ichor-fix) | small to medium | nothing |
| 7 | [Replay for programs with tasks](#7-replay-for-programs-with-tasks) | large, uncertain | written design |
| 8 | [Step backward through a crash](#8-step-backward-through-a-crash) | large | written design |
| 9 | [Calling C libraries](#9-calling-c-libraries) | large | written design, decision C |

Items 5 and 6 depend on nothing above them, so either can fill a gap between larger ones.

## Decisions for the owner

- **A. Network access. Decided 2026-12-27:** a program goes online only through `Net`; `build`, `run`,
  `check` and `test` never go online to compile or check.
  **Still open for item 4:** may one explicit command, `ichor add`, download packages?
- **B. Whole numbers in JSON.** `std.json` holds every number as `f64`, so integers above 2^53 lose
  precision silently. Proposal: add an integer variant before item 5, because changing it later
  breaks programs.
- **C. C code.** Item 9 lets a program step outside the memory safety guarantee. Decide whether
  Ichor wants that at all before any work on it.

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

**Left: running programs.** The page shows recorded output for unchanged examples and runs nothing.

Running edited programs needs gcc. Options:
- a server that compiles and runs strangers' code: quickest, but costs money and must be isolated;
- a C compiler inside the browser: no server, but a large download;
- an interpreter for the checked program: small and safe, but a second implementation to keep
  identical to the first.

Choose once people use the page.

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

**Goal:** installing a package shows what it can reach. If an update reaches for more, the build stops.

**Today:** `ichor audit FILE --allow LIST` answers this for a whole program. It starts at `main`, which
a library does not have. `ichor.toml` only marks the project root; its contents are never read.

1. Let `ichor audit` start from every public function of a library.
2. Give `ichor.toml` contents: name, version, dependencies, and the permissions granted to each.
3. Add `ichor add`. It fetches a package, prints what it can reach, and asks. No code from a package
   runs during installation.
4. Write a lock file with exact versions, content hashes and granted permissions.
5. On every build compare what each package reaches with what was granted. Anything extra is an
   error that names the package, the permission and the function using it.
6. Start with packages from Git addresses. A central registry needs hosting, accounts and moderation,
   so wait until there are packages to put in it.

The compiler runs on Node, which can already download.

**Done when:** a test updates a package from one that only computes to one that reads files, and the
build fails naming the function.

## 5. Automatic JSON

**Goal:** `deriving Json` turns a type into JSON and back.

**Today:** `std.json` parses and encodes a `Json` value. `deriving Json` is `E0201`, and `SPEC.md` §12
leaves it out of version 1.

1. Settle decision B.
2. Specify the format: structs as objects, enum variants, `None`, missing fields, unknown fields.
3. Generate the code beside the existing derives in `src/emit_derive.ts`.
4. Make decoding errors name the place, such as `users[3].age: expected a number`.

**Done when:** a property test encodes and decodes random values of a derived type and gets them back.

## 6. `ichor fix`

**Goal:** the compiler makes the change it already suggests.

**Today:** `src/suggest.ts` finds "did you mean `name`?", but a diagnostic carries it only as text.

1. Add an optional fix to `Diagnostic` in `src/diag.ts`: a place and its replacement text.
2. Fill it in where there is one clear answer. Start with misspelled names.
3. `ichor fix FILE` shows the changes, `--write` applies them. If the result has a new error, write
   nothing.
4. Offer the same fixes in the editor through `ichor lsp`.

Never add `.clone()` or a new `uses` automatically. The first can hide a cost, the second grants a
permission, and both should be a person's choice.

**Done when:** every kind of fix has a before and after test, and running it twice changes nothing more.

## 7. Replay for programs with tasks

**Goal:** a bug that depends on timing happens again every time you replay it.

**Today:** `--record`, `replay` and `--recordable` reject programs that start tasks.

**Idea to test:** tasks share data only through channels, `Mutex`, `Atomic` and handlers. Recording the
order of those operations, and enforcing it on replay, should be enough. This is not proven.

1. Write the design first: every operation whose order matters, including cancellation and `first`.
2. Build a prototype for channels only. Measure how much recording slows programs down.
3. Continue only if the result is exact. A replay that is usually right is worse than none.

**Done when:** a program that fails now and then fails identically on 1000 replays of one recording.

## 8. Step backward through a crash

**Goal:** open a recording and walk back to where a value went wrong.

**Today:** a recording holds what the outside world answered, not the program's variables. Going back
therefore means running again from the start and stopping earlier.

1. Write the design: what counts as a step, and how variables are shown.
2. First version: `ichor replay --trace` lists the functions entered and each answer from outside, up to
   the crash.
3. Then stop at a chosen step and show its variables, and move by running again. Add saved states only
   if long recordings turn out to be too slow.

**Done when:** a crash caused by a value set much earlier can be traced to that line from the recording
alone.

## 9. Calling C libraries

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
