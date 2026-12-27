// Capabilities (SPEC.md §9): `uses` checking (E0510), `Interface.method(..)` calls, `with`.
//
// The *capability context* is `BodyCx.caps`: the set of interfaces that may be used at the
// point being checked. It starts as the function's `uses` clause (every host interface in
// `main`, `Console` in tests) and `with I = h { .. }` checks its body under a copy with `I`
// added (`withCaps`). The set is never mutated, so it can be saved and passed around as a
// value: a checker for closures keeps it for a non-escaping closure (its effects are charged
// to the enclosing function) and sets `BodyCx.capsEscaping` for an escaping one, which turns
// every capability use inside into E0512.

import type { Span } from "./diag.ts";
import type * as A from "./ast.ts";
import { didYouMean } from "./suggest.ts";
import { checkLooseArg } from "./check_closure.ts";
import type { Checker, ExprHandlers } from "./check.ts";
import { checkArgs, checkOverlap } from "./check_call.ts";
import { checkBlock } from "./check_control.ts";
import { checkFrozen } from "./freeze.ts";
import { markFallible } from "./check_errors.ts";
import type { TExpr, TWithBinding, PlacePath } from "./tast.ts";
import { placePath, pathsOverlap } from "./tast.ts";
import type { InterfaceInfo } from "./types.ts";
import { prune, typeStr, STR } from "./types.ts";

/** The host interfaces of SPEC.md §9, declared in std/prelude.ic. */
export const HOST_INTERFACES = ["Console", "Fs", "Clock", "Env", "Random", "Net"] as const;

/** A host interface by name (they live in the prelude); null if the prelude is missing. */
export function hostInterface(cx: Checker, name: string): InterfaceInfo | null {
  const item = cx.program.prelude?.items.get(name);
  return item && item.kind === "interface" ? item : null;
}

/** E0510 (E0512 in an escaping closure) unless the capability context has `cap`. */
export function requireCapability(cx: Checker, cap0: InterfaceInfo | string, what: string, span: Span): void {
  const body = cx.body;
  if (body === null) return;
  const cap = typeof cap0 === "string" ? hostInterface(cx, cap0) : cap0;
  if (cap === null || body.caps.has(cap)) return;
  if (body.capsEscaping) {
    cx.error(
      "E0512",
      `${what} needs the \`${cap.name}\` capability, but an escaping closure may not use capabilities`,
      span,
      "a handler must not outlive its `with` block",
    );
    return;
  }
  const where = body.fn
    ? `add \`uses ${cap.name}\` to \`fn ${body.fn.name}\`, or install a handler with \`with ${cap.name} = ..\``
    : `tests use only \`Console\` implicitly: install a handler with \`with ${cap.name} = ..\``;
  cx.error("E0510", `${what} needs the \`${cap.name}\` capability`, span, where);
}

/** Runs `f` with the interfaces `extra` added to the capability context. */
export function withCaps<T>(cx: Checker, extra: InterfaceInfo[], f: () => T): T {
  const body = cx.body;
  if (body === null) return f();
  const saved = body.caps;
  body.caps = new Set([...saved, ...extra]);
  try {
    return f();
  } finally {
    body.caps = saved;
  }
}

/** The interface a type expression names (`Store`, `module.Store`); null (reported) otherwise. */
export function resolveInterface(cx: Checker, t: A.TypeExpr, quiet = false): InterfaceInfo | null {
  if (t.kind === "TName" && t.args.length === 0 && t.path.length <= 2) {
    const last = t.path[t.path.length - 1]!;
    let item;
    if (t.path.length === 2) {
      const mod = cx.moduleAlias(t.path[0]!.name);
      if (mod !== null) {
        if (quiet) item = mod.items.get(last.name);
        else {
          item = cx.itemOf(mod, last);
          if (item === null) return null;
        }
      }
    } else item = cx.item(last.name);
    if (item && item.kind === "interface") return item;
    if (quiet) return null;
    if (item) {
      cx.error("E0201", `\`${last.name}\` is not an interface`, t.span);
      return null;
    }
  }
  if (!quiet) cx.error("E0201", `unknown interface \`${t.span.file.text.slice(t.span.start, t.span.end)}\``, t.span);
  return null;
}

/** The interfaces of a `uses` clause. */
export function resolveUses(cx: Checker, uses: A.TypeExpr[]): InterfaceInfo[] {
  const out: InterfaceInfo[] = [];
  for (const u of uses) {
    const iface = resolveInterface(cx, u);
    if (iface === null) continue;
    if (out.includes(iface)) cx.error("E0202", `capability \`${iface.name}\` is listed more than once`, u.span);
    else out.push(iface);
  }
  return out;
}

/** If the expression names an interface here (`Store`, `module.Store`), which. */
export function interfaceOf(cx: Checker, e: A.Expr): InterfaceInfo | null {
  if (e.kind === "Name" && e.typeArgs === null) {
    if (cx.lookup(e.name) || cx.typeParams.has(e.name)) return null;
    const item = cx.item(e.name);
    return item && item.kind === "interface" ? item : null;
  }
  if (e.kind === "Field" && e.obj.kind === "Name" && e.obj.typeArgs === null && e.typeArgs === null) {
    const mod = cx.moduleAlias(e.obj.name);
    const item = mod?.items.get(e.name.name);
    if (!mod || !item || item.kind !== "interface") return null;
    return cx.itemOf(mod, e.name) === null ? null : item;
  }
  return null;
}

/** `Interface.method(args)`. */
export function ifaceCall(cx: Checker, iface: InterfaceInfo, name: A.Ident, args: A.Expr[], span: Span): TExpr {
  const what = `\`${iface.name}.${name.name}\``;
  cx.requireCap(iface, what, span);
  const method = iface.methods.get(name.name);
  if (!method) {
    for (const a of args) checkLooseArg(cx, a);
    cx.error("E0201", `interface \`${iface.name}\` has no method \`${name.name}\``, name.span, didYouMean(name.name, iface.methods.keys()));
    return cx.errorExpr(span);
  }
  const checked = checkArgs(cx, method.params, args, span, what);
  if (checked.length !== method.params.length) return { kind: "Error", type: method.ret, span };
  checkOverlap(cx, checked);
  return markFallible({ kind: "IfaceCall", iface, method, args: checked, type: method.ret, span }, method.errors);
}

/**
 * `print(x)` / `println(x)` / `eprintln(x)`: shorthands for the `Console` methods, which take
 * the `Show` text of `x`. `checked` is the call as checked against the built-in signature.
 */
export function consoleShorthand(cx: Checker, name: string, checked: TExpr): TExpr {
  if (checked.kind !== "Builtin") return checked;
  const iface = hostInterface(cx, "Console");
  const method = iface?.methods.get(name);
  if (!iface || !method) return checked;
  const arg = checked.args[0]!.expr;
  const text: TExpr = prune(arg.type).k === "str" ? arg : { kind: "Interp", parts: [arg], type: STR, span: arg.span };
  return { kind: "IfaceCall", iface, method, args: [{ mode: "read", expr: text }], type: checked.type, span: checked.span };
}

export const exprHandlers: ExprHandlers = {
  With(cx, e, expected, discard) {
    const bindings: TWithBinding[] = [];
    const installed: InterfaceInfo[] = [];
    const frozen: { path: PlacePath; ast: A.Expr }[] = [];
    for (const b of e.bindings) {
      const iface = resolveInterface(cx, b.iface);
      const byRef = b.handler.kind === "Ref";
      const ast = b.handler.kind === "Ref" ? b.handler.operand : b.handler;
      const mark = cx.inferenceMark();
      const handler = cx.checkExpr(ast, null);
      cx.finishInference(mark);
      if (iface === null) continue;
      if (installed.includes(iface)) {
        cx.error("E0202", `\`${iface.name}\` is given a handler more than once in this \`with\``, b.iface.span);
        continue;
      }
      // the body is checked with the interface available even if the handler is wrong
      installed.push(iface);
      const t = cx.resolved(handler.type);
      if (t.k === "error" || handler.kind === "Error") continue;
      const impl = t.k === "struct" || t.k === "enum" ? iface.impls.get(t.decl) : undefined;
      if (!impl) {
        cx.error(
          "E0511",
          `\`${typeStr(t)}\` does not implement the interface \`${iface.name}\``,
          b.handler.span,
          t.k === "struct" || t.k === "enum" ? `add \`impl ${iface.name} for ${t.decl.name}\`` : "a handler is a value of a struct or enum type",
        );
        continue;
      }
      if (byRef) {
        if (!cx.requireMutable(handler, "inout-arg")) continue;
        const path = placePath(handler);
        if (path !== null) {
          const clash = frozen.find((f) => pathsOverlap(f.path, path));
          if (clash) {
            cx.error("E0410", "this place is already borrowed as another handler of the same `with`", b.handler.span);
            continue;
          }
          frozen.push({ path, ast });
        }
      }
      // an impl whose methods `uses` other interfaces captures their handlers here
      for (const u of impl.uses) {
        cx.requireCap(u, `the handler \`${typeStr(t)}\` (its \`impl ${iface.name}\` uses it)`, b.handler.span);
      }
      const local = byRef ? null : cx.newLocal(`with_${iface.name}`, t, true, "let", b.handler.span);
      if (local !== null) local.hidden = true;
      bindings.push({ iface, impl, byRef, handler, local });
    }
    const body = withCaps(cx, installed, () => checkBlock(cx, e.body, expected, discard));
    for (const f of frozen) {
      checkFrozen(cx, body, f.path, "exclusive", f.ast, "it is borrowed as a handler by the enclosing `with`");
    }
    return { kind: "With", bindings, body, type: body.type, span: e.span };
  },
};
