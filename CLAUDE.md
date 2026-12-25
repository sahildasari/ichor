# Ichor — working rules for every agent

Ichor is a new programming language. `SPEC.md` is the contract: read the sections that cover
your task before writing code or tests. If you find the spec wrong, ambiguous or
unimplementable, fix `SPEC.md` in the same change and say so in your report.

## Toolchain (this is all that is installed)

- Node 26 runs TypeScript directly (`node src/main.ts`): **erasable syntax only** — no `enum`,
  no `namespace`, no constructor parameter properties, no decorators. Use `import type` for
  types and include the `.ts` extension in relative imports.
- `npx tsc --noEmit` type-checks (TypeScript is a dev dependency; the compiler has **zero
  runtime dependencies**).
- gcc 13 (C11, pthreads). No clang, Rust, Go, LLVM. Do not install system packages.

## Layout

```
bin/ichor            launcher (node src/main.ts "$@")
src/                 the compiler, TypeScript
  main.ts            CLI: run | build | check | test | emit-c
  lexer.ts parser.ts ast.ts            front end (whole grammar of SPEC.md)
  resolve.ts types.ts check*.ts        names, types, traits, effects, errors
  own.ts                               ownership / borrow checking, drop placement
  emit*.ts                             C code generation
  diag.ts                              diagnostics (codes from SPEC.md §13)
runtime/             C runtime linked into every program (ic_*.h / ic_*.c)
std/                 standard library written in Ichor (std/*.ic), prelude in std/prelude.ic
tests/
  run.mjs            test driver:  node tests/run.mjs [filter]
  run/<area>/*.ic    must compile and run; expected stdout in the sibling `*.out` file
  reject/<area>/*.ic must fail to compile; first line `//! error: E0401` (optionally `@LINE`)
  panic/<area>/*.ic  must compile, then panic: first line `//! panic: <substring of stderr>`; exit status 70
  itest/<area>/*.ic  files run with `ichor test`; first line `//! tests: N passed, M failed`
  spec/              same four kinds, written from SPEC.md by independent authors
  found/             regression tests for bugs found by reviewers
examples/            example programs
docs/                user documentation
```

## Rules

1. **Never break the suite.** `npx tsc --noEmit && node tests/run.mjs` must pass before you
   finish. If a test in `tests/spec/` is wrong according to `SPEC.md`, fix the test and note
   it; if the compiler is wrong, fix the compiler. Never delete or weaken a test to get green.
   A feature not implemented yet may be listed in `tests/KNOWN_FAILING.txt` (one path per
   line, with a `# reason`); the driver reports these separately. Remove entries as you
   make them pass.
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
   dir), never next to sources. No telemetry, no network access at build or run time.
8. Keep compiler errors in the `error[E....]` format of SPEC.md §13 — tests match on the code.
