# Ichor documentation

- **What is this?** [What Ichor is](about.md): the problem, the design, what it guarantees and when to
  use something else.
- **I want to learn it.** [Getting started](getting-started.md) to install it, then
  [Learn Ichor](learn.md): twelve lessons with exercises, for anyone who has programmed before.
- **I know Rust, Go or C++ already.** The [tour](tour.md) shows the whole language on one page.
- **The compiler gave me an error.** `ichor explain E0401`, or [Diagnostics](diagnostics.md).

| Page | What it covers |
|---|---|
| [What Ichor is](about.md) | purpose, design, how a program is compiled, guarantees and limits |
| [Getting started](getting-started.md) | installing, a first program, tests, a release build |
| [Learn Ichor](learn.md) | a course: twelve lessons, each with a program, a mistake and an exercise |
| [Tour](tour.md) | the whole language, in the order you would meet it |
| [Recipes](recipes.md) | short programs for everyday jobs |
| [Ownership](ownership.md) | parameter modes, moves, borrows, and what the model makes harder |
| [Errors](errors.md) | error sets, `?`, `else`, `catch`, `try`, and panics |
| [Capabilities](capabilities.md) | `interface`, `uses`, `with`, host services and test doubles |
| [Testing](testing.md) | `test` and `prop` blocks, shrinking, seeds |
| [Concurrency](concurrency.md) | `group`, `gather`, `first`, channels, mutexes, atomics |
| [Packages](packages.md) | using and writing packages, and what each one may reach |
| [Performance](performance.md) | what the compiler optimises, habits that help, how to measure |
| [Standard library](stdlib.md) | reference tables for the prelude and built-in types |
| [Command line](cli.md) | commands, options, exit status, environment variables |
| [Diagnostics](diagnostics.md) | every compile error code, with an example and a fix |

The language is defined by [SPEC.md](../SPEC.md). Where it and a page here disagree, the
specification is right.

Longer programs are in [`examples/`](../examples/), and editor support is in [`editors/`](../editors/README.md).
