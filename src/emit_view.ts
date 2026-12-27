// Pieces of a string without copies.
//
//     for line in text.lines() {            // `line` points into `text`
//         let fields = line.split(",")      // a list of strings that point into `line`
//         total += u64.parse(fields[2])?
//     }
//
// `lines`, `split`, `slice` and `trim` return strings of their own. When a piece is only read, and
// its source is only read for as long as the piece exists, nobody can tell a copy from a view: an
// `ic_str` with cap == 0, like a literal's, whose bytes are those of the source. Destroying a view
// does nothing, and whatever wants to keep it has to `clone` it, which always copies.
//
// "Only read" is decided by a list of the uses that are known to be reads (`onlyRead`). Any other
// mention of the piece or of the variable holding the source, in the region where the piece is
// alive, means that the ordinary copy is made.

import type { TArg, TExpr, TStmt, LocalVar } from "./tast.ts";
import type { FnGen } from "./emit.ts";
import { isPlace, placeRoot } from "./tast.ts";
import { isCopy, prune } from "./types.ts";
import { emitExpr, emitPlace } from "./emit_expr.ts";

type BuiltinT = Extract<TExpr, { kind: "Builtin" }>;
type ForEachT = Extract<TExpr, { kind: "ForEach" }>;
type Tree = TExpr | TStmt;

/** Parts of a node that hold no expressions. */
const NOT_CODE = new Set([
  "kind", "span", "type", "local", "fn", "decl", "def", "field", "iface", "method", "variant", "typeArgs", "captures",
  "pat", "params", "ret", "errors", "errType", "impl", "frozen", "text", "value32",
]);

/**
 * Is every mention of the variables `vars` in the tree a read that ends with the expression it
 * is in? `reading`: the context of `e` itself only reads its value.
 */
function onlyRead(e: Tree, vars: ReadonlySet<LocalVar>, reading: boolean): boolean {
  const go = (x: TExpr, r: boolean): boolean => onlyRead(x, vars, r);
  /** A place that is written to, borrowed for writing or taken: not one of `vars`, whatever its type. */
  const touched = (x: TExpr): boolean => {
    const root = placeRoot(x);
    return !(root !== null && vars.has(root)) && go(x, false);
  };
  const args = (as: TArg[]): boolean => as.every((a) => (a.mode === "inout" ? touched(a.expr) : go(a.expr, a.mode === "read")));
  const rest = (x: Tree): boolean => children(x).every((c) => onlyRead(c, vars, false));
  /** An operand: strings and `Copy` values are read; an operator of the program may take others. */
  const operand = (x: TExpr): boolean => go(x, prune(x.type).k === "str");
  switch (e.kind) {
    case "Local":
      return !vars.has(e.local) || reading || isCopy(e.type);
    case "Field":
    case "TupleField":
    case "Deref":
      return go(e.obj, reading || isCopy(e.type));
    case "Index":
      return go(e.obj, reading || isCopy(e.type)) && go(e.index, true);
    case "Call":
    case "Builtin":
    case "IfaceCall":
      return args(e.args);
    case "CallValue":
      return go(e.callee, false) && args(e.args);
    case "Unary":
      return operand(e.operand);
    case "Binary":
    case "Logical":
      return operand(e.lhs) && operand(e.rhs);
    case "Assign":
      // (`m[k] = v` takes the key)
      return touched(e.target) && go(e.value, false) && !(e.target.kind === "Index" && e.target.coll !== "list" && !go(e.target.index, false));
    case "Match":
    case "IfLet":
    case "WhileLet":
      // (names bound in a borrowed value cannot be moved either)
      if (e.mode !== "borrow") return (e.mode === undefined || touched(e.scrut)) && rest(e);
      return go(e.scrut, true) && rest({ ...e, scrut: { ...e, kind: "Unit" } as TExpr });
    case "With":
      return e.bindings.every((b) => touched(b.handler)) && go(e.body, false);
    case "Interp":
      return e.parts.every((p) => typeof p === "string" || go(p, true));
    case "ForEach":
      return (e.byRef ? touched(e.iter) : go(e.iter, true)) && go(e.body, false);
    case "Closure":
      return !(e.escaping && e.captures.some((c) => vars.has(c.local))) && go(e.body, false);
    // these run their code at another time, or on another thread
    case "Defer":
    case "Group":
    case "Spawn":
    case "Gather":
    case "First":
      return false;
    default:
      return rest(e);
  }
}

/** The expressions and statements directly below a node (match arms and the like included). */
function children(node: object): Tree[] {
  const out: Tree[] = [];
  const add = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(add);
    else if (typeof v === "object" && v !== null) {
      if ("kind" in v) out.push(v as Tree);
      else out.push(...children(v));
    }
  };
  for (const [key, v] of Object.entries(node)) if (!NOT_CODE.has(key)) add(v);
  return out;
}

/** The variable that a view of the string `e` would depend on; null if there is none to rely on. */
function sourceOf(e: TExpr): LocalVar | null {
  if (!isPlace(e)) return null;
  const root = placeRoot(e);
  // what an `inout` variable refers to might also be reached through a handler
  return root === null || root.mode === "inout" ? null : root;
}

/** `split` by a literal is the usual one; an empty separator means something else. */
function plainSeparator(e: BuiltinT): boolean {
  const sep = e.args[1]?.expr;
  return sep !== undefined && sep.kind === "StrLit" && sep.value.length > 0;
}

const MAKES_VIEW: Record<string, string> = {
  "str.lines": "ic_str_lines_view",
  "str.split": "ic_str_split_view",
  "str.slice": "ic_str_slice_view",
  "str.trim": "ic_str_trim_view",
};

/** The count-bounded variants of the list-making views: pieces into caller storage. */
const MAKES_VIEW_N: Record<string, string> = {
  "str.lines": "ic_str_lines_view_n",
  "str.split": "ic_str_split_view_n",
};

/** Pieces of a list view kept on the stack; more than this and the heap list is made. */
const VIEW_STACK_CAP = 8;

/**
 * `let x = source.split(..)` and the like, followed by `rest` in the same block: the C value of
 * `x` if it can be made of views, else null (nothing was emitted then).
 */
export function letView(f: FnGen, s: Extract<TStmt, { kind: "Let" }>, rest: Tree[]): string | null {
  const e = s.init;
  if (f.stepName !== null) return null; // it only saves time (design/step-back.md)
  if (s.pat.kind !== "Bind" || s.else !== null || e.kind !== "Builtin") return null;
  const make = Object.hasOwn(MAKES_VIEW, e.def.id) ? MAKES_VIEW[e.def.id]! : null;
  if (make === null || (e.def.id === "str.split" && !plainSeparator(e))) return null;
  const source = sourceOf(e.args[0]!.expr);
  if (source === null) return null;
  const vars = new Set([source, s.pat.local]);
  if (!rest.every((r) => onlyRead(r, vars, false))) return null;
  const at = emitPlaceOnce(f, e.args[0]!.expr);
  const args = e.args.slice(1).map((a) => {
    const v = emitExpr(f, a.expr);
    return f.isTemp(v) ? v : f.alias(a.expr.type, v);
  });
  if (e.def.id === "str.slice") args.push(f.loc(e.span));
  const makeN = Object.hasOwn(MAKES_VIEW_N, e.def.id) ? MAKES_VIEW_N[e.def.id]! : null;
  if (makeN !== null) {
    // the pieces usually fit a stack buffer: no list storage to allocate and free. The
    // result is `ic_list{buf, n, 0}` — cap 0, so nothing treats it as heap storage — and
    // onlyRead above proved nothing pushes to it, grows it or lets it escape the block.
    const buf = f.fresh("view_buf");
    const n = f.fresh("view_n");
    f.line(`ic_str ${buf}[${VIEW_STACK_CAP}];`);
    f.line(`uint64_t ${n} = ${makeN}(${[at, ...args].join(", ")}, ${buf}, ${VIEW_STACK_CAP});`);
    return `(${n} == UINT64_MAX ? ${make}(${[at, ...args].join(", ")}) : (ic_list){${buf}, ${n}, 0})`;
  }
  return `${make}(${[at, ...args].join(", ")})`;
}

/** The string as a named shallow copy: the place is evaluated once. */
function emitPlaceOnce(f: FnGen, e: TExpr): string {
  return f.alias(e.type, emitPlace(f, e));
}

/**
 * `for piece in source.lines()` / `.split("..")`: the head of a C loop that steps through the
 * source, and the C variable that holds the piece; null if the list has to be made.
 */
export function forEachView(f: FnGen, e: ForEachT): { head: string; piece: string } | null {
  const it = e.iter;
  if (f.stepName !== null) return null;
  if (e.byRef || it.kind !== "Builtin" || prune(it.type).k !== "app") return null;
  const lines = it.def.id === "str.lines";
  if (!lines && !(it.def.id === "str.split" && plainSeparator(it))) return null;
  const from = it.args[0]!.expr;
  let src: string;
  if (isPlace(from)) {
    const source = sourceOf(from);
    // (`continue` and `break` leave nothing behind: the piece owns nothing)
    if (source === null || !onlyRead(e.body, new Set([source]), false)) return null;
    src = emitPlaceOnce(f, from);
  } else {
    // a temporary of the scope around the loop: nothing else can name it
    if (!safeToRun(e.body)) return null;
    const v = emitExpr(f, from);
    src = f.isTemp(v) ? v : f.alias(from.type, v);
  }
  const pos = f.fresh("pos");
  const piece = f.fresh("piece");
  f.line(`uint64_t ${pos} = 0;`);
  f.line(`ic_str ${piece};`);
  if (lines) return { head: `ic_str_next_line(${src}, &${pos}, &${piece})`, piece };
  const sep = emitExpr(f, it.args[1]!.expr);
  return { head: `ic_str_next_part(${src}, ${sep}, &${pos}, &${piece})`, piece };
}

/** No tasks and no `defer`, whatever variables they use. */
function safeToRun(e: TExpr): boolean {
  return onlyRead(e, new Set(), false);
}
