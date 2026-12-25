# Ichor documentation

Start with the tour. The other pages each take one topic further.

| Page | What it covers |
|---|---|
| [Tour](tour.md) | the whole language, in the order you would meet it |
| [Ownership](ownership.md) | parameter modes, moves, borrows, and what the model makes harder |
| [Errors](errors.md) | error sets, `?`, `else`, `catch`, `try`, and panics |
| [Capabilities](capabilities.md) | `interface`, `uses`, `with`, host services and test doubles |
| [Testing](testing.md) | `test` and `prop` blocks, shrinking, seeds |
| [Concurrency](concurrency.md) | `group`, `gather`, `first`, channels, mutexes, atomics |
| [Standard library](stdlib.md) | reference tables for the prelude and built-in types |
| [Diagnostics](diagnostics.md) | every compile error code, with an example and a fix |

The language is defined by [SPEC.md](../SPEC.md). Where it and a page here disagree, the
specification is right.

To install and run the compiler, see the [README](../README.md#get-started). Longer programs
are in [`examples/`](../examples/), and editor support is in [`editors/`](../editors/README.md).
