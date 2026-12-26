# Ichor documentation

New to Ichor? Read [Getting started](getting-started.md), then the [tour](tour.md). The topic pages
each take one part of the language further.

| Page | What it covers |
|---|---|
| [Getting started](getting-started.md) | installing, a first program, tests, a release build |
| [Tour](tour.md) | the whole language, in the order you would meet it |
| [Recipes](recipes.md) | short programs for everyday jobs |
| [Ownership](ownership.md) | parameter modes, moves, borrows, and what the model makes harder |
| [Errors](errors.md) | error sets, `?`, `else`, `catch`, `try`, and panics |
| [Capabilities](capabilities.md) | `interface`, `uses`, `with`, host services and test doubles |
| [Testing](testing.md) | `test` and `prop` blocks, shrinking, seeds |
| [Concurrency](concurrency.md) | `group`, `gather`, `first`, channels, mutexes, atomics |
| [Performance](performance.md) | what the compiler optimises, habits that help, how to measure |
| [Standard library](stdlib.md) | reference tables for the prelude and built-in types |
| [Command line](cli.md) | commands, options, exit status, environment variables |
| [Diagnostics](diagnostics.md) | every compile error code, with an example and a fix |

The language is defined by [SPEC.md](../SPEC.md). Where it and a page here disagree, the
specification is right.

Longer programs are in [`examples/`](../examples/), and editor support is in [`editors/`](../editors/README.md).
