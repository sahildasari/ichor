# Working on Ichor

Everything you need to make your first change. You do not have to understand the whole compiler for it.

## Set up

You need x86-64 Linux, Node 26+ and gcc (tested with 13); the [README](README.md#try-it) shows how to install them. Some tests also use `git`, `openssl` and `libcurl.so.4`.

```sh
git clone https://github.com/sahildasari/ichor.git
cd ichor
npm install                      # only for type checking and editor support
bin/ichor run examples/hello.ic  # it works if this prints a greeting
node tests/run.mjs               # the whole suite, about five minutes
```

There is no build step. Node runs the TypeScript in `src/` as it is, so a change works the moment you save it.

## How a program becomes an executable

```
hello.ic
  | src/lexer.ts, src/parser.ts     text to syntax tree
  | src/check*.ts                   names, types, errors, capabilities
  | src/own.ts                      who owns each value, and when it is freed
  | src/emit*.ts                    typed tree to one C file
  v
gcc, together with runtime/
```

See each stage for yourself:

```sh
bin/ichor parse examples/hello.ic    # the syntax tree
bin/ichor check examples/hello.ic    # stop after checking
bin/ichor emit-c examples/hello.ic   # the C code
```

## Where to look

| I want to | Look in |
|---|---|
| change or add an error message | `src/check*.ts`, then its entry in `docs/diagnostics.md` |
| add a function to the standard library | [`std/`](std/README.md) |
| fix the C code that comes out | [`src/emit*.ts`](src/README.md) and [`runtime/`](runtime/README.md) |
| improve the docs | [`docs/`](docs/README.md) |
| work on the editor support | `src/lsp*.ts` and [`editors/`](editors/README.md) |
| work on the website | [`site/`](site/README.md) |

## Make a change

1. Read the section of [SPEC.md](SPEC.md) that covers it. It says what the language does. If your change is a new rule,
   write it there first.
2. Add a test that fails. [`tests/README.md`](tests/README.md) shows how; most are one small `.ic` file.
3. Change the code until the test passes.
4. Update the docs if a user would notice.
5. Run the checks.

```sh
npx tsc --noEmit
node tests/run.mjs               # or: node tests/run.mjs ownership   for tests with that in their path
node tests/docs.mjs              # runs the code in README and docs
```

Some changes need more:

| If you touched | Also run |
|---|---|
| `runtime/` or `src/emit*.ts` | `node tests/run.mjs --asan` and `node tests/step.mjs` |
| tasks or the recorder | `node tests/run.mjs --tsan conc` and `node tests/replay.mjs` |
| what `src/frontend.ts` imports | `node tests/browser.mjs` |
| `src/emit_js*.ts` or `runtime/js/` | `node tests/js.mjs` |
| `site/` | `node site/build.mjs`, and `node tests/play.mjs` if you have Playwright |

## Rules

- **Safe first.** If the compiler cannot check something, it rejects it with a clear message.
- **Never weaken a test** to make it pass.
- **No runtime dependencies** in the compiler.
- **TypeScript that Node can run directly:** no `enum`, `namespace` or parameter properties. Use `import type` for
  types, and write the `.ts` in imports.
- **Only claim what a test shows,** in the docs as well.
- **Original work.** Do not copy code or text from other languages.

## Easy to get wrong

- The compiler runs in a worker thread with a large stack, where `process.stdin` is a dummy. `src/main.ts` passes
  standard input on for `ichor lsp`.
- In generated C a list with `cap == 0` does not own its storage. Only read-only uses may get one; `onlyRead` in
  `src/emit_view.ts` decides.
- The recorder is compiled in only with `--record` or `--recordable`. Ordinary programs must not grow because of it.
- Exit status 70 is a panic. 71 is a replay that no longer matches its recording.

## Ideas for a first task

- Do the [course](docs/learn.md) with its [exercises](exercises/README.md) and fix whatever confused you.
- Load the Vim files from [`editors/vim/`](editors/vim/README.md). Nobody has run them yet.
- Install the VS Code extension and try it on a program with several files.

Bigger open work: `Fs` cannot create a directory or rename a file; reading very large files line by line is slower than in
C, Zig, Go, Rust and C++; macOS is untested.
