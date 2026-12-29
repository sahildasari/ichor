# Language server tests

| File | What it does |
|---|---|
| `cases.mjs` | the tests: open a file, ask something, compare the answer |
| `client.mjs` | a tiny editor that talks to `ichor lsp` |

Run them with `node tests/run.mjs lsp/`.
