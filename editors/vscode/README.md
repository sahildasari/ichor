# VS Code extension

Colours, errors as you type, quick fixes, hover, go to definition and completion for `.ic` files.
[How to install it](../README.md#vs-code).

| File | What it does |
|---|---|
| `package.json` | tells VS Code what the extension offers |
| `extension.js` | starts `ichor lsp` and passes messages between it and VS Code |
| `language-configuration.json` | comments, brackets, indentation |
| [`syntaxes/`](syntaxes/README.md) | colours |
| [`test/`](test/README.md) | a check of the colours |

The answers themselves come from the compiler, in `src/lsp.ts` and `src/lsp_features.ts`.
