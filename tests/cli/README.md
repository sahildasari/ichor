# Command line tests

| File | What it tests |
|---|---|
| `cases.mjs` | start here: options, exit statuses, files that cannot be read, examples and exercises |
| `fix.mjs` | `ichor fix`, each kind of change before and after |
| `fix_preview.test.mjs` | alignment of lines in previews of fixes |
| `add_io.test.mjs` | recovery when a package installation cannot write its files |
| `safety.test.mjs` | build output aliases and the replay flags |
| `packages.mjs` | `ichor add` and packages |
| `step.mjs` | `ichor replay --step` |
| [`sessions/`](sessions/README.md) | whole sessions of `--step` as they look in a terminal |

A case has some files, a command, and what must come out. Run them with `node tests/run.mjs cli/`.
