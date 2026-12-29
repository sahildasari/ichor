# Ichor — working rules for every agent

`CONTRIBUTING.md` is the introduction for people: setup, where to look, which checks to run.

Ichor is a new programming language. `SPEC.md` is the contract: read the sections that cover
your task before writing code or tests. If you find the spec wrong, ambiguous or
unimplementable, fix `SPEC.md` in the same change and say so in your report.

## Toolchain (this is all that is installed)

- Node 26 runs TypeScript directly (`node src/main.ts`): **erasable syntax only** — no `enum`,
  no `namespace`, no constructor parameter properties, no decorators. Use `import type` for
  types and include the `.ts` extension in relative imports.
- `npx tsc --noEmit` type-checks (TypeScript is a dev dependency; the compiler has **zero
  runtime dependencies**).
- The tests of `Net` need the `openssl` command and the library `libcurl.so.4` (no headers).
- `ichor add` and its tests (`tests/cli/packages.mjs`) need the `git` command.
- gcc 13 (C11, pthreads). No clang, Rust, Go, LLVM. Do not install system packages.

## Layout

```
bin/ichor            launcher (node src/main.ts "$@")
src/                 the compiler, TypeScript
  main.ts            CLI: run | build | check | fix | test | emit-c
  lexer.ts parser.ts ast.ts            front end (whole grammar of SPEC.md)
  resolve.ts types.ts check*.ts        names, types, traits, effects, errors
  derive_json.ts                       the impl that `deriving Json` stands for, written as Ichor source
  own.ts                               ownership / borrow checking, drop placement
  emit*.ts                             C code generation (emit_step.ts: only for `replay --trace` and `--step`)
  emit_js*.ts                          JavaScript generation, only for the website, which runs programs in the browser
  step.ts input.ts                     the session of `replay --step`; reading a line that is typed
  lsp.ts lsp_features.ts               language server (`ichor lsp`): diagnostics, quick fixes, hover, definition, completion
  frontend.ts files.ts                 load + parse + check as one call; the only file access it has (the website replaces it)
  toml.ts manifest.ts                  ichor.toml and ichor.lock
  packages.ts permissions.ts           installed packages: hashes, and what each may reach (SPEC.md §4)
  add.ts git.ts                        `ichor add`: the only code of the compiler that goes online
  diag.ts                              diagnostics (codes from SPEC.md §13)
  fix.ts                               `ichor fix`: applies the changes that diagnostics carry, checking after each
  explain.ts                           `ichor explain`: prints the entry in docs/diagnostics.md
runtime/             C runtime linked into every program (ic_*.h / ic_*.c)
  js/rt.js           the same for the programs that the website runs
std/                 standard library written in Ichor (std/*.ic), prelude in std/prelude.ic
tests/
  run.mjs            test driver:  node tests/run.mjs [path-substring-filter]
  cli/fix.mjs        the cases for `ichor fix`: each kind of change, before and after
  cli/sessions/      sessions of `ichor replay --step`, as they look in a terminal
  cli/packages.mjs   the cases for packages; their Git repositories are made on the spot by run.mjs
  net/server.mjs     the local HTTP(S) server for the `net: true` cases of tests/cli/cases.mjs
  replay.mjs         records and replays programs with tasks (design/replay-tasks.md); also --asan, --tsan, --measure
  step.mjs           replays the test programs with `--trace`, reads their variables, and compares (design/step-back.md); also --asan, --tsan, --measure
  browser.mjs        the website's copy of the checker against the compiler's; run it after changing what frontend.ts imports
  js.mjs             runs the test programs as JavaScript and expects the same; run it after changing emit_js*.ts, rt.js or what the language does
  play.mjs           uses the website's page in Chromium; needs Playwright, which this project does not install
  run/<area>/        must compile and run; expected stdout in the sibling `NAME.out` file
  reject/<area>/     must fail to compile; first line `//! error: E0401` (optionally `E0401 @LINE`)
  panic/<area>/      must compile, then panic: first line `//! panic: <substring of stderr>`; exit status 70
  itest/<area>/      run with `ichor test`; first line `//! tests: N passed, M failed`
  parse/<area>/      must parse (`ichor parse`); an optional sibling `NAME.ast` is the expected AST JSON
  spec/{run,reject,panic,itest}/<area>/   same four kinds, written from SPEC.md by independent authors
  found/{run,reject,panic,itest}/<area>/  regression tests for bugs found by reviewers
  known_failing/<area>.txt                (create it if needed) tests not passing yet: one repo-relative path per line, then `# reason`
```
A test case is a file `NAME.ic`, or a directory `NAME/` holding `main.ic` (plus other modules
it imports, and `main.out` for run tests). Directives are the first line of the entry file.
```
examples/            example programs; run and tested by tests/cli/cases.mjs
exercises/           one per lesson of docs/learn.md; must fail as they are, solutions/ must pass
docs/                user documentation
design/              how the harder parts work and why; not user documentation
```

## Rules

1. **Never break the suite.** `npx tsc --noEmit && node tests/run.mjs` must pass before you
   finish. If a test in `tests/spec/` is wrong according to `SPEC.md`, fix the test and note
   it; if the compiler is wrong, fix the compiler. Never delete or weaken a test to get green.
   A test for a feature not implemented yet may be listed in `tests/known_failing/<area>.txt`;
   the driver reports these separately (and reports listed tests that now pass, so the entry
   can be removed). Remove entries as you make them pass.
2. **Other agents are working in this tree at the same time.** Touch only the paths your task
   names. Commit only your own paths (`git add <paths>`, never `git add -A` or `git commit -a`).
   If `git` reports an index lock, wait a few seconds and retry. Never rewrite history,
   never `git stash`, never `git checkout`/`reset` files you did not write.
3. **Commit early and often** with messages like `parser: struct literals`. End commit messages with
   `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.
4. **Soundness over features.** If a construct cannot be checked safely yet, reject it with a
   clear diagnostic rather than accept something that could corrupt memory. Generated C must
   compile with `gcc -std=c11 -Wall` without errors, and run clean of leaks and invalid
   accesses for the test programs (use `-fsanitize=address,undefined` when debugging).
5. **Honest claims.** Do not write that something works unless a test shows it. Do not write
   comparisons with other languages that you have not measured.
6. **Original work.** Ichor was inspired by the Blood language (github.com/anomalyco/blood)
   and by Koka, Effekt, Hylo, Zig and Trio. Do not copy code, text, examples or naming from
   Blood; write our own. The README states this lineage truthfully.
7. Generated C and build artifacts go in a temp/cache directory (`.ichor-cache/` or the OS temp
   dir), never next to sources. No telemetry. A program goes online only through `Net` (SPEC.md §9);
   the compiler only for `ichor add`, which the owner allowed on 2026-12-27. `build`, `run`'s compile
   step, `check`, `test` and every other command never do. Tests talk to
   `tests/net/server.mjs` on this machine at most.
8. **READMEs.** Every folder that people browse has a short one in plain words; test areas are covered by the README above
   them. A new file or folder goes into its folder's README in the same change.
9. Keep compiler errors in the `error[E....]` format of SPEC.md §13 — tests match on the code.
