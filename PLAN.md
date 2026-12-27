# Plan: what to build next

Nine additions in order of importance, written 2026-12-27 against version 1.1.0. Nothing here
exists yet unless it says "today". Each item gives the goal, where the code stands, the steps, and
the test that proves it is finished.

| # | Item | Size | Needs first |
|---|---|---|---|
| 1 | [Small gaps](#1-small-gaps) | small | nothing |
| 2 | [Try it in the browser](#2-try-it-in-the-browser) | medium, large to run programs | nothing |
| 3 | [Networking as a permission](#3-networking-as-a-permission) | large | owner's decision A |
| 4 | [Packages with permissions](#4-packages-with-permissions) | large | decision A, better after 3 |
| 5 | [Automatic JSON](#5-automatic-json) | medium | decision B |
| 6 | [`ichor fix`](#6-ichor-fix) | small to medium | nothing |
| 7 | [Replay for programs with tasks](#7-replay-for-programs-with-tasks) | large, uncertain | written design |
| 8 | [Step backward through a crash](#8-step-backward-through-a-crash) | large | written design |
| 9 | [Calling C libraries](#9-calling-c-libraries) | large | written design, decision C |

Items 5 and 6 depend on nothing above them, so either can fill a gap between larger ones.

## Decisions for the owner

- **A. Network access.** `CLAUDE.md` rule 7 says "no network access at build or run time". Items 3
  and 4 need that narrowed. Proposal: a program goes online only through `Net`, the compiler only in
  the explicit command `ichor add`, and `build`, `run`, `check` and `test` never do.
- **B. Whole numbers in JSON.** `std.json` holds every number as `f64`, so integers above 2^53 lose
  precision silently. Proposal: add an integer variant before item 5, because changing it later
  breaks programs.
- **C. C code.** Item 9 lets a program step outside the memory safety guarantee. Decide whether
  Ichor wants that at all before any work on it.

## 1. Small gaps

**Goal:** remove what got in the way while writing `examples/hunt`.

**1a. `u32` to `char`.** Today `char(n)` is `E0310` for a `u32`, since not every number is a character.
- Add `char.try(n) -> char?`, matching the existing `T.try(x)`. `None` for surrogates and for
  anything above U+10FFFF.
- Make the `E0310` message suggest it.
- Files: `src/check_conv.ts`, the conversion code in `src/emit*.ts`, `SPEC.md` §2.

**1b. Is this path a directory?** Today the only sign is `Fs.list` failing.
- Add `Fs.is_dir(path) -> bool` to the host, `MemFs`, `ichor audit` and the recorder. The recording
  needs a new event, so check what an older `ichor replay` does with it.
- A new interface method breaks every `impl Fs` that people wrote themselves (`E0601`). That is cheap
  now and expensive after launch, so do it early and add any other missing `Fs` method at the same time.
- Decide how symbolic links count. A directory walk that follows them can loop forever.
- Files: `std/prelude.ic`, `src/builtins.ts`, `runtime/ic_rt.c`, `runtime/ic_record.c`, `SPEC.md` §9.

**1c. Closures that read borrowed parameters.** Today this is `E0403`:

```ichor
fn shout(name: str) -> u64 {
    let size = (n: u64) => n + name.len()
    size(1)
}
```

- Allow a closure bound with `let` to borrow what it captures if it is only called, or passed to a
  parameter that cannot keep it. If it is returned, stored or moved, today's rule stays.
- While such a closure is alive, what it borrows cannot be moved or changed.
- This changes the ownership rules, so it is the riskiest part of item 1. Write the rule in `SPEC.md`
  §6 and §10 first, and more `reject` tests than `run` tests.
- Files: `src/check_closure.ts`, `src/own.ts`, `src/emit_closure.ts`.

**Done when:** `examples/hunt` uses all three and is shorter for it, and the suite passes with `--asan`.

## 2. Try it in the browser

**Goal:** someone edits Ichor on the website and sees its errors without installing anything.

**Today:** the checker is TypeScript. Outside the command line and the language server, only
`src/diag.ts`, `src/modules.ts` and `src/explain.ts` import Node modules, all for files and paths.

1. Move file access in `diag.ts` and `modules.ts` behind a small "read this file" function, so the
   standard library and the user's text can come from memory.
2. Bundle the checker for the browser and run it in a worker, so a slow check never freezes the page.
   The compiler gets a large stack on Node; test how deeply nested code behaves without one.
3. Build the page: editor, live errors, the `ichor explain` text beside each error, and a menu of
   examples. For unchanged examples show output saved when the site was built, labelled as such.
4. Running edited programs is a separate step, since it needs gcc. Options:
   - a server that compiles and runs strangers' code: quickest, but costs money and must be isolated;
   - a C compiler inside the browser: no server, but a large download;
   - an interpreter for the checked program: small and safe, but a second implementation to keep
     identical to the first.

   Ship steps 1 to 3 first and choose once people use the page.

**Done when:** a test runs the browser bundle over every `reject` test and gets the same error codes as
`ichor check`.

## 3. Networking as a permission

**Goal:** a function that goes online says `uses Net`, and tests swap in a fake internet.

**Today:** no `Net`. The pattern to follow is `Fs`: a host interface, a test double, an entry in
`ichor audit`, an event in the recording.

1. Design the interface in `SPEC.md` §9. Start with one HTTP request and its response. Leave servers
   and raw sockets for later.
2. Settle HTTPS early. The runtime links only the C library today and HTTPS needs a TLS library.
   Never write our own, and never fall back to plain HTTP silently.
3. Add `FakeNet` to the prelude: prepared answers per address, and an error for any other address.
4. Give every request a time limit, and make cancelling a task end its request.
5. Record responses, so a failure caused by a server's answer replays offline. Recordings would then
   hold private data such as tokens; say so in the docs.
6. Let `ichor audit` show the address when it is a literal, as it does for file paths.

**Done when:** an example that calls a web API is tested with `FakeNet`, replays with the network off,
and `ichor audit --allow Console` rejects it.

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

The compiler runs on Node, which can already download, so this does not strictly need item 3. It is
still better after it: "wants the internet" means little while nothing can use the internet.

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
