# Tests

```sh
node tests/run.mjs              # everything, about five minutes
node tests/run.mjs ownership    # only tests with "ownership" in their path
```

## Add a test

Most tests are one small Ichor file. Its folder says what must happen, and its first line says the details.

| It should | Put it in | First line of the file |
|---|---|---|
| run and print something | [`run/`](run/README.md) | nothing special; the output goes in `NAME.out` |
| be refused by the compiler | [`reject/`](reject/README.md) | `//! error: E0401`, or `//! error: E0401 @12` for line 12 |
| stop with a panic | [`panic/`](panic/README.md) | `//! panic: part of the message` |
| pass or fail its own `test` blocks | [`itest/`](itest/README.md) | `//! tests: 2 passed, 0 failed` |
| only be read by the parser | [`parse/`](parse/README.md) | nothing special |

For example, `tests/reject/ownership/my_case.ic`:

```ichor
//! error: E0401 @5
fn main() {
    let a = [1, 2]
    let b = a
    println(a)
}
```

Then run it with `node tests/run.mjs my_case`. A test that needs several files is a folder with a `main.ic` in it.

Inside each kind the folders are named after a part of the language, such as `ownership/`, `errors/` or `strings/`. Pick the one that
fits.

## The other folders

| Folder | What is in it |
|---|---|
| [`spec/`](spec/README.md) | the same kinds of test, written from the specification alone |
| [`found/`](found/README.md) | a test for each bug that was found |
| [`cli/`](cli/README.md) | the `ichor` command: options, files, exit statuses |
| [`lsp/`](lsp/README.md) | the language server for editors |
| [`net/`](net/README.md) | a small web server on this machine, for the network tests |

## The other scripts

| Script | What it checks |
|---|---|
| `docs.mjs` | the code in the README and the docs compiles and runs |
| `browser.mjs` | the website's checker says the same as the compiler |
| `js.mjs` | programs do the same as JavaScript |
| `play.mjs` | the website's page, in a real browser (needs Playwright) |
| `replay.mjs` | recorded programs with tasks repeat exactly |
| `step.mjs` | `ichor replay --step` shows the right variables |

## Hunting memory mistakes

```sh
node tests/run.mjs --asan         # bad memory access and undefined behaviour
node tests/run.mjs --tsan conc    # data races, in the tests about tasks
```

A test for something that is not built yet can be listed in `tests/known_failing/AREA.txt`, one path to a line and then
`# reason`. There are none at the moment.
