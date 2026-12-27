# Editor support for Ichor

Syntax highlighting and a language server for Ichor source files. The only file extension is
`.ic`; the language id (VS Code) and filetype (Vim) is `ichor`. The grammars follow
`SPEC.md` §1.

`ichor lsp` is the language server (`src/lsp.ts`): JSON-RPC over standard input and output.
It checks open documents like `ichor check` — unsaved text included — and publishes the
diagnostics, offers the changes of `ichor fix` as quick fixes, and answers hover (types and signatures), go to definition and completion
(names in scope, fields, methods). It keeps running on half-typed code. The tests in
`tests/lsp/` drive it over stdio; `docs/cli.md` has the user-facing description.

```
editors/
  vscode/                               VS Code extension folder
    package.json                        manifest: language `ichor`, extension `.ic`,
                                        `ichor.serverPath` setting
    extension.js                        the language client: starts `ichor lsp`, no dependencies
    language-configuration.json         comments, brackets, auto-closing pairs, indentation
    syntaxes/ichor.tmLanguage.json      TextMate grammar (scope `source.ichor`)
    test/sample.ic                      one of every token class
    test/check.mjs                      grammar sanity check (plain Node, no dependencies)
  vim/                                  Vim / Neovim runtime files
    ftdetect/ichor.vim                  *.ic -> filetype ichor
    syntax/ichor.vim                    syntax highlighting
    ftplugin/ichor.vim                  comment format, 4-space indentation
```

## VS Code

The extension is not published to a marketplace. Install it from this checkout in one of
two ways.

**Link the folder** (picks up later changes to the grammar and `extension.js` after
"Developer: Reload Window"):

```sh
# Linux / macOS, from the repository root
mkdir -p ~/.vscode/extensions
ln -s "$PWD/editors/vscode" ~/.vscode/extensions/ichor-lang.ichor-0.0.1
```

On Windows copy the folder instead: `editors\vscode` to
`%USERPROFILE%\.vscode\extensions\ichor-lang.ichor-0.0.1`. For VSCodium the directory is
`~/.vscode-oss/extensions`; for a remote/SSH or WSL window it is `~/.vscode-server/extensions`
on the remote side. Restart VS Code afterwards.

**Or try it without installing:**

```sh
code --extensionDevelopmentPath="$PWD/editors/vscode" editors/vscode/test/sample.ic
```

Open any `.ic` file; the language mode in the status bar should read "Ichor". To see which
scope a token received, run "Developer: Inspect Editor Tokens and Scopes" from the command
palette.

### The language server

With the extension installed, opening an `.ic` file activates `extension.js`, which starts
`ichor lsp` and speaks LSP to it: diagnostics appear as you type, Ctrl+. offers a fix where there is one, hover shows types and
signatures, F12 jumps to a definition, and Ctrl+Space (or `.`) completes names, fields and
methods. Server messages are in the "Ichor" output channel.

The server command is the first of: the `ichor.serverPath` setting, `node src/main.ts lsp`
of the checkout the extension folder belongs to (the linked-folder install above), or
`ichor lsp` with `ichor` on `PATH`. If the server exits it is restarted after a second.

`ichor lsp` is a plain process: any editor that speaks LSP can drive it the same way —
point it at `ichor lsp` (or `node /path/to/checkout/src/main.ts lsp`).

The TextMate grammar also works in other editors that load `.tmLanguage.json` files
(Sublime Text, the JetBrains TextMate bundle support, and so on); point them at the
`editors/vscode` folder. That use has not been tried.

### What the grammar marks

| Token class | Scope |
|---|---|
| `// line`, `/// doc`, nested `/* block */` comments | `comment.line.double-slash`, `comment.line.documentation`, `comment.block` |
| test directives `//! error: E0401 @12`, `//! panic: ...`, `//! tests: ...` | `comment.line.directive`, `keyword.other.directive` |
| diagnostic codes inside comments (`E0401`, `W0001`) | `constant.other.error-code` |
| control keywords (`if match for raise catch try with spawn` ...) | `keyword.control` |
| `group` / `gather` / `first`, only when `{` follows | `keyword.control.concurrency` |
| declaration keywords (`fn let var struct enum trait impl interface const type test prop`) | `storage.type` |
| `pub own inout` | `storage.modifier` |
| `uses where deriving as assert` | `keyword.other` |
| `self`, `Self`, `true` / `false` | `variable.language.self`, `storage.type.self`, `constant.language.boolean` |
| built-in types (`i64 u8 f64 bool char str` ...) | `support.type.primitive` |
| names starting with an uppercase letter (the case rule) | `entity.name.type` |
| all-caps names of two or more characters (`MAX_ROWS`) | `variable.other.constant` |
| `Some None Ok Err Less Equal Greater` | `support.constant.variant` |
| integers in base 10, 16 (`0xff`), 2 (`0b1010`), 8 (`0o17`), with `_` | `constant.numeric.integer.*` |
| floats (`1.0`, `2.5e-3`, `1e21`) | `constant.numeric.float` |
| tuple fields (`t.0.1` is two indexes, not a float) | `constant.numeric.integer.tuple-index` |
| chars `'a'`, `'\n'`, `'\u{1F600}'` | `string.quoted.single`, `constant.character.escape` |
| strings, escapes, `{expr}` interpolation (nests: braces and strings inside it) | `string.quoted.double`, `constant.character.escape`, `meta.interpolation` |
| raw strings `r"..."` | `string.quoted.double.raw` |
| function names at `fn name`, at calls `name(` / `name<T>(`, prelude calls | `entity.name.function`, `entity.name.function.call`, `support.function.prelude` |
| `test "name"` / `prop "name"` names | `entity.name.function.test` |
| module path after `import`, `.field` | `entity.name.namespace`, `variable.other.member` |
| operators, including `+% -% *%`, `..=`, `=>`, `->`, `?`, `!` | `keyword.operator.*` |
| unknown escapes, an empty interpolation `{}` | `invalid.illegal.*` |

Known limits of a regex grammar:

- An uppercase name is coloured as a type whether it is a type, trait, interface, enum variant
  or generic parameter; the grammar cannot tell them apart. A one-letter constant (`std.math`'s
  `E`) is coloured as a type, and an all-caps type name (`IO`) as a constant.
- `<` and `>` of generic argument lists are coloured as comparison operators (`>>` as a shift).
- `group`, `gather` and `first` are treated as keywords whenever a `{` follows them, which is
  a little wider than the rule in `SPEC.md` ("at the start of an expression").
- The grammars accept `\'` inside strings and `\"` inside chars, as the compiler's lexer does;
  `SPEC.md` §1 lists `\"` for strings and `\'` for chars only.

### Checking the grammar

```sh
node editors/vscode/test/check.mjs
```

This parses the three JSON files, compiles every regular expression, tokenizes
`test/sample.ic` with a small TextMate interpreter written for this purpose, and checks about
two hundred tokens for the expected scope, and that every scope the grammar defines occurs in
the sample. The script uses JavaScript regular expressions while VS Code uses Oniguruma, so it
is a sanity check of the rules, not a test of VS Code itself; the grammar only uses regex
syntax that both engines share. The grammar has not yet been looked at inside a running
VS Code.

`test/sample.ic` is a valid program as well: `ichor run` runs it, and `ichor test` passes its
tests.

## Vim and Neovim

With Vim 8+ packages, link or copy `editors/vim` into a `start` package directory:

```sh
# Vim, from the repository root
mkdir -p ~/.vim/pack/ichor/start
ln -s "$PWD/editors/vim" ~/.vim/pack/ichor/start/ichor

# Neovim
mkdir -p ~/.local/share/nvim/site/pack/ichor/start
ln -s "$PWD/editors/vim" ~/.local/share/nvim/site/pack/ichor/start/ichor
```

Or add the folder to the runtime path in `~/.vimrc` / `init.vim`:

```vim
set runtimepath+=/path/to/ichor/editors/vim
```

Filetype detection and syntax must be on (`filetype plugin on` and `syntax on`; both are the
default in Neovim). Open a `.ic` file and check with `:set filetype?`, which should print
`filetype=ichor`.

The Vim syntax file covers the same token classes as the TextMate grammar, linked to the
standard highlight groups (`Comment`, `SpecialComment`, `String`, `SpecialChar`, `Number`,
`Float`, `Type`, `Constant`, `Function`, `Statement`, `Structure`, ...). Test names are linked
to `Title` and diagnostic codes in comments to `Underlined`.

The Vim files were written against the Vim documentation and have **not been run**: the
machine they were written on has no Vim build with syntax support. Please report anything
that looks wrong when you first load them.
