# Standard library

Written in Ichor itself. If you can read an Ichor program, you can read this.

| File | How to use it | What it has |
|---|---|---|
| `prelude.ic` | always there, no import | the everyday types and functions |
| `json.ic` | `import std.json` | reading and writing JSON |
| `math.ic` | `import std.math` | constants such as `PI` |
| `url.ic` | `import std.url` | making text safe for a web address |

Lists, maps and strings also have built-in methods, which are in `src/builtins*.ts` and [`runtime/`](../runtime/README.md).

Users read about all of it in [docs/stdlib.md](../docs/stdlib.md), and [SPEC.md](../SPEC.md) §12 has the rules. A change
here needs both, and a test in `tests/`.
