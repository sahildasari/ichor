# The compiler

TypeScript that Node runs directly, with no build step and no dependencies. Every file starts with a comment that says
what it does.

**Where to start reading:** `main.ts` → `cli.ts` → `driver.ts`. The last one has the whole path from source file to
executable.

```
lexer → parser → check → own → emit → gcc
```

## 1. Reading source

| File | What it does |
|---|---|
| `lexer.ts` | text to tokens |
| `parser.ts` | functions, structs and other items; `parse_expr.ts`, `parse_type.ts` and `parse_pattern.ts` do the rest |
| `ast.ts` | the shape of the syntax tree |
| `modules.ts` | finds and loads imported files |
| `files.ts` | the only file access these stages have, so that the website can replace it |

## 2. Checking

| File | What it does |
|---|---|
| `check.ts` | starts the checker: syntax tree in, typed tree out |
| `check_decl.ts`, `check_types.ts` | declarations, imports, signatures, names of types |
| `check_expr.ts`, `check_call.ts`, `check_conv.ts` | expressions, calls, number conversions |
| `check_stmt.ts`, `check_control.ts`, `check_iter.ts` | statements, `if`, `match`, loops, iterators |
| `check_pattern.ts`, `exhaust.ts` | patterns, and whether a `match` covers every case |
| `check_errors.ts`, `errsets.ts` | error sets, `?`, `catch` |
| `check_caps.ts`, `check_fnuses.ts` | capabilities: `uses` and `with` |
| `check_traits.ts`, `traits.ts` | traits and their implementations |
| `check_closure.ts`, `check_task.ts`, `check_prop.ts` | closures, tasks, property tests |
| `check_inst.ts`, `mono.ts` | copies of generic functions, and that there are finitely many |
| `own.ts`, `freeze.ts` | ownership: moves, borrows, and where each value is freed |
| `builtins.ts`, `builtins_coll.ts`, `builtins_conc.ts` | functions and methods the compiler knows |
| `derive_json.ts` | the code that `deriving Json` stands for |
| `consteval.ts`, `f32.ts` | constants worked out while compiling, exact `f32` values |
| `types.ts`, `tast.ts` | the shapes of types and of the typed tree |

## 3. Writing C

| File | What it does |
|---|---|
| `emit.ts` | typed tree to one C file |
| `emit_expr.ts`, `emit_stmt.ts`, `emit_pattern.ts` | expressions, statements, patterns |
| `emit_own.ts`, `emit_scope.ts` | who frees what, and leaving a block |
| `emit_types.ts`, `emit_derive.ts`, `emit_traits.ts` | C types, and helpers such as printing and comparing |
| `emit_errors.ts`, `emit_caps.ts`, `emit_closure.ts` | errors, capabilities, closures |
| `emit_task.ts`, `emit_prop.ts` | tasks, property tests |
| `emit_loop.ts`, `emit_view.ts` | speed: fewer index checks, no copies of text that is only read |
| `emit_step.ts` | only for `replay --trace` and `--step` |

`emit_js.ts`, `emit_js_expr.ts`, `emit_js_data.ts` and `emit_js_builtins.ts` write JavaScript instead. Only the website uses
them, to run programs in the browser.

## 4. Commands and tools

| File | What it does |
|---|---|
| `main.ts`, `cli.ts` | the command line |
| `driver.ts`, `frontend.ts` | the whole pipeline, and the part of it up to checking |
| `diag.ts`, `suggest.ts` | error messages and "did you mean" |
| `fix.ts`, `explain.ts`, `audit.ts` | `ichor fix`, `ichor explain`, `ichor audit` |
| `step.ts`, `input.ts` | `ichor replay --step`, and reading what you type into it |
| `lsp.ts`, `lsp_features.ts` | the language server for editors |
| `add.ts`, `git.ts` | `ichor add`, the only code here that goes online |
| `packages.ts`, `permissions.ts`, `manifest.ts`, `toml.ts` | installed packages and what each may reach |

Before you change something, read [CONTRIBUTING.md](../CONTRIBUTING.md).
