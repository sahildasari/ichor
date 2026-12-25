// Built-in operations of `Channel`, `Mutex`, `Atomic` (SPEC.md §11) and `cancelled()`, over
// runtime/ic_task.h and runtime/ic_conc.h. The fallible and higher-order methods (`send`,
// `recv`, `lock`) are written in Ichor in std/prelude.ic on top of the hidden ones here.

import type { AppType, Type } from "./types.ts";
import { BOOL, I64, U64, UNIT, prune, appType, optionOf } from "./types.ts";
import { BUILTIN_FNS, method, stat } from "./builtins.ts";
import type { SpecFn, BuiltinEmitCx } from "./builtins.ts";

const elem: SpecFn = (t) => (prune(t) as AppType).args[0]!;
const targ = (t: Type): Type => (prune(t) as AppType).args[0]!;

BUILTIN_FNS.set("cancelled", {
  id: "cancelled", name: "cancelled", self: null, params: [], ret: BOOL, effect: "effect", atoms: false,
  c: () => "ic_task_cancelled()",
});

// ---------------------------------------------------------------- Channel<T>

stat("Channel", "new", [U64], "Self", "effect", (a, cx) => {
  const t = targ(cx.ret);
  return `ic_chan_new(sizeof(${cx.ctype(t)}), (size_t)(${a[0]}), ${cx.drop(t)})`;
});
// false: the channel is closed (or the task cancelled) and the value, not taken, is destroyed
method("Channel", "__send", "read", [{ own: elem }], BOOL, "effect", (a, cx) => {
  const t = targ(cx.recv);
  const v = cx.tmp(t, a[1]!);
  const send = `ic_chan_send(${a[0]}, &${v}) == IC_CHAN_OK`;
  const drop = cx.drop(t);
  return drop === "0" ? `(${send})` : `((${send}) ? true : (${drop}(&${v}), false))`;
}, false, { hidden: true });
function receive(name: string, fn: string): void {
  method("Channel", name, "read", [], (t, lang) => optionOf(lang, elem(t, lang)), "effect", (a: string[], cx: BuiltinEmitCx) => {
    const v = cx.scratch(targ(cx.recv));
    return `(${fn}(${a[0]}, &${v}) == IC_CHAN_OK ? ${cx.some(cx.ret, v)} : ${cx.none(cx.ret)})`;
  }, false, { hidden: true });
}
receive("__recv", "ic_chan_recv");
receive("__try_recv", "ic_chan_try_recv");
method("Channel", "close", "read", [], UNIT, "effect", (a) => `ic_chan_close(${a[0]})`);

// ---------------------------------------------------------------- Mutex<T>

stat("Mutex", "new", [{ own: elem }], "Self", "effect", (a, cx) => {
  const t = targ(cx.ret);
  const m = cx.scratch(cx.ret);
  return `(${m} = ic_mutex_new(sizeof(${cx.ctype(t)})), *(${cx.ctype(t)} *)ic_mutex_value(${m}) = ${a[0]}, ${m})`;
});
// locks and yields the contents' address as a box, which `__unlock` takes back (never freed as a box)
method("Mutex", "__lock", "read", [], (t, lang) => appType("Box", [elem(t, lang)]), "effect", (a) => `((ic_box)ic_mutex_lock(${a[0]}))`, false, {
  hidden: true,
});
method("Mutex", "__unlock", "read", [{ own: (t) => appType("Box", [targ(t)]) }], UNIT, "effect", (a) => `((void)(${a[1]}), ic_mutex_unlock(${a[0]}))`, false, {
  hidden: true,
});

// ---------------------------------------------------------------- Atomic

stat("Atomic", "new", [I64], appType("Atomic", []), "effect", (a) => `ic_atomic_new(${a[0]})`);
method("Atomic", "load", "read", [], I64, "effect", (a) => `ic_atomic_load(${a[0]})`);
method("Atomic", "store", "read", [I64], UNIT, "effect", (a) => `ic_atomic_store(${a[0]}, ${a[1]})`);
method("Atomic", "add", "read", [I64], I64, "effect", (a) => `ic_atomic_add(${a[0]}, ${a[1]})`);
