// Built-in methods of `List`, `Map`, `Set` and `Box` that need runtime support.
//
// Only the primitive operations live here (as C templates over runtime/ic_rt.h and
// runtime/ic_map.h). Everything that can be expressed with them is written in Ichor in
// std/prelude.ic (`impl<T> List<T> { .. }`): `pop`, `get`, `first`, `contains`, `Map.insert`,
// `Map.get`, ... A `hidden` method is a building block for the prelude only.
//
// C representation: a `List<T>` is an `ic_list` (pointer, length, capacity) by value; a
// `Map`/`Set` is a pointer to a heap `ic_map` (so that copies of the handle agree); a `Box<T>`
// is a pointer to one heap `T`. Element types are erased: templates pass `sizeof(T)`.

import type { Type, AppType } from "./types.ts";
import { BOOL, U64, UNIT, STR, prune } from "./types.ts";
import type { SpecFn } from "./builtins.ts";
import { method, stat } from "./builtins.ts";

const arg = (i: number): SpecFn => (t) => (prune(t) as AppType).args[i]!;
/** element of a list / set, contents of a box, key of a map */
const elem = arg(0);
const val = arg(1);
const targ = (t: Type, i = 0): Type => (prune(t) as AppType).args[i]!;

// ---------------------------------------------------------------- List<T>

stat("List", "new", [], "Self", "pure", () => `((ic_list){0, 0, 0})`);
stat("List", "with_capacity", [U64], "Self", "pure", (a, cx) => `ic_list_with_capacity(${a[0]}, sizeof(${cx.ctype(targ(cx.ret))}))`);
stat("List", "__filled", [U64, elem], "Self", "pure", (a, cx) => {
  const t = targ(cx.ret);
  const clone = cx.cloneFn(t);
  const args = `${a[0]}, &${cx.tmp(t, a[1]!)}, sizeof(${cx.ctype(t)})`;
  return clone === "0" ? `ic_list_filled(${args})` : `ic_list_filled_clone(${args}, ${clone})`;
}, false, { hidden: true });
method("List", "len", "read", [], U64, "pure", (a) => `(${a[0]}).len`);
method("List", "push", "inout", [{ own: elem }], UNIT, "effect", (a, cx) => {
  const t = targ(cx.recv);
  return `ic_list_push(${a[0]}, &${cx.tmp(t, a[1]!)}, sizeof(${cx.ctype(t)}))`;
});
method("List", "insert", "inout", [U64, { own: elem }], UNIT, "effect", (a, cx) => {
  const t = targ(cx.recv);
  return `ic_list_insert(${a[0]}, ${a[1]}, &${cx.tmp(t, a[2]!)}, sizeof(${cx.ctype(t)}), ${cx.loc})`;
});
method("List", "remove", "inout", [U64], elem, "effect", (a, cx) => {
  const t = targ(cx.recv);
  const out = cx.scratch(t);
  return `(ic_list_remove(${a[0]}, ${a[1]}, &${out}, sizeof(${cx.ctype(t)}), ${cx.loc}), ${out})`;
});
// (elements that leave a collection without being handed to anyone are destroyed: SPEC.md §6)
method("List", "clear", "inout", [], UNIT, "effect", (a, cx) => {
  const t = targ(cx.recv);
  return `ic_list_truncate_drop(${a[0]}, 0, sizeof(${cx.ctype(t)}), ${cx.drop(t)})`;
});
method("List", "truncate", "inout", [U64], UNIT, "effect", (a, cx) => {
  const t = targ(cx.recv);
  return `ic_list_truncate_drop(${a[0]}, ${a[1]}, sizeof(${cx.ctype(t)}), ${cx.drop(t)})`;
});
method("List", "swap", "inout", [U64, U64], UNIT, "effect", (a, cx) =>
  `ic_list_swap(${a[0]}, ${a[1]}, ${a[2]}, sizeof(${cx.ctype(targ(cx.recv))}), ${cx.loc})`);
method("List", "extend", "inout", [{ own: "Self" }], UNIT, "effect", (a, cx) =>
  `ic_list_extend(${a[0]}, ${a[1]}, sizeof(${cx.ctype(targ(cx.recv))}))`);
method("List", "reverse", "inout", [], UNIT, "effect", (a, cx) => `ic_list_reverse(${a[0]}, sizeof(${cx.ctype(targ(cx.recv))}))`);
method("List", "sort", "inout", [], UNIT, "effect", (a, cx) => {
  const t = targ(cx.recv);
  return `${cx.sortFn(t)}(${a[0]})`;
}, false, { needs: (t) => [[targ(t), "Ord"]] });
// building blocks of `sort_by`: see ic_list_copy_to, ic_list_adopt and ic_list_move_down in ic_rt.h
method("List", "__copy_to", "read", [{ inout: "Self" }, U64, U64, U64], UNIT, "effect", (a, cx) =>
  `ic_list_copy_to(&${a[0]}, ${a[1]}, ${a[2]}, ${a[3]}, ${a[4]}, sizeof(${cx.ctype(targ(cx.recv))}))`, false, { hidden: true });
method("List", "__adopt", "inout", [{ inout: "Self" }], UNIT, "effect", (a) => `ic_list_adopt(${a[0]}, ${a[1]})`, false, { hidden: true });
method("List", "__move_down", "inout", [U64, U64], UNIT, "effect", (a, cx) =>
  `ic_list_move_down(${a[0]}, ${a[1]}, ${a[2]}, sizeof(${cx.ctype(targ(cx.recv))}))`, false, { hidden: true });
method("List", "join", "read", [STR], STR, "pure", (a) => `ic_list_join(${a[0]}, ${a[1]})`, false, {
  check: (t) => (prune(targ(t)).k === "str" || prune(targ(t)).k === "error" ? null : "`join` works on a `List<str>`"),
});

// ---------------------------------------------------------------- Map<K, V>

const keyNeeds = (t: Type): [Type, "Hash" | "Eq"][] => [[targ(t), "Hash"], [targ(t), "Eq"]];

/** `hash, &key, eq` for a lookup of the key in the C local `k`. */
function probe(cx: { key(t: Type): { hash: string; eq: string } }, keyType: Type, k: string): string {
  const fns = cx.key(keyType);
  return `${fns.hash}(&${k}), &${k}, ${fns.eq}, 0`;
}

stat("Map", "new", [], "Self", "pure", (_a, cx) =>
  cx.maps.mapNew(targ(cx.ret, 0), targ(cx.ret, 1)), false, { needs: keyNeeds });
method("Map", "len", "read", [], U64, "pure", (a) => `((uint64_t)ic_map_len(${a[0]}))`);
method("Map", "has", "read", [elem], BOOL, "pure", (a, cx) => {
  const kt = targ(cx.recv);
  return `(${cx.maps.mapFind(kt, targ(cx.recv, 1), a[0]!, `&${cx.tmp(kt, a[1]!)}`)} != 0)`;
});
// the address of the value of a key, as a number (0 if the key is missing). Valid until the map changes.
method("Map", "__find", "read", [elem], U64, "pure", (a, cx) => {
  const kt = targ(cx.recv);
  return `((uint64_t)(uintptr_t)${cx.maps.mapFind(kt, targ(cx.recv, 1), a[0]!, `&${cx.tmp(kt, a[1]!)}`)})`;
}, false, { hidden: true });
method("Map", "clear", "inout", [], UNIT, "effect", (a, cx) => `ic_map_clear(*(${a[0]}), ${cx.mapDrop(cx.recv)}, 0)`);
// as __find, and stores what __take needs to know
method("Map", "__locate", "read", [elem, { inout: U64 }], U64, "effect", (a, cx) => {
  const kt = targ(cx.recv);
  return `((uint64_t)(uintptr_t)${cx.maps.mapLocate(kt, targ(cx.recv, 1), a[0]!, `&${cx.tmp(kt, a[1]!)}`, a[2]!)})`;
}, false, { hidden: true });
// removes the entry that __locate found and yields the value
method("Map", "__take", "inout", [U64, U64], val, "effect", (a, cx) => {
  const kt = targ(cx.recv, 0);
  const oldKey = cx.scratch(kt);
  const out = cx.scratch(targ(cx.recv, 1));
  // the stored key leaves the map with the entry and is destroyed; the value goes to the caller
  const dk = cx.drop(kt);
  return `(ic_map_remove_at(*(${a[0]}), (void *)(uintptr_t)${a[1]}, ${a[2]}, &${oldKey}, &${out}), ${dk === "0" ? "" : `${dk}(&${oldKey}), `}${out})`;
}, false, { hidden: true });

// the address of the value of a key, as a number: the entry is made if the key is missing (from a
// copy of the key and the default), else the default is destroyed. Valid until the map changes.
method("Map", "__slot", "inout", [elem, { own: val }], U64, "effect", (a, cx) => {
  const kt = targ(cx.recv, 0);
  const vt = targ(cx.recv, 1);
  const k = cx.tmp(kt, a[1]!);
  const v = cx.tmp(vt, a[2]!);
  const found = cx.scratch(BOOL);
  const at = cx.scratch(U64);
  const m = `*(${a[0]})`;
  const dv = cx.drop(vt);
  const slot = `(void *)(uintptr_t)${at}`;
  const lookup = `${at} = (uint64_t)(uintptr_t)${cx.maps.mapEntry(kt, vt, m, `&${k}`, `&${found}`)}`;
  const fill = `(*(${cx.ctype(kt)} *)ic_map_key_of(${m}, ${slot}) = ${cx.clone(kt, k)}, *(${cx.ctype(vt)} *)${slot} = ${v}, (void)0)`;
  return `(${lookup}, ${found} ? ${dv === "0" ? "(void)0" : `${dv}(&${v})`} : ${fill}, ${at})`;
}, false, { hidden: true });

// ---------------------------------------------------------------- Set<T>

stat("Set", "new", [], "Self", "pure", (_a, cx) => cx.maps.mapNew(targ(cx.ret), null), false, { needs: keyNeeds });
method("Set", "len", "read", [], U64, "pure", (a) => `((uint64_t)ic_map_len(${a[0]}))`);
method("Set", "has", "read", [elem], BOOL, "pure", (a, cx) => {
  const kt = targ(cx.recv);
  return `(${cx.maps.mapFind(kt, null, a[0]!, `&${cx.tmp(kt, a[1]!)}`)} != 0)`;
});
method("Set", "insert", "inout", [{ own: elem }], BOOL, "effect", (a, cx) => {
  const kt = targ(cx.recv);
  const k = cx.tmp(kt, a[1]!);
  const found = cx.scratch(BOOL);
  // found: the set keeps its own, this one is destroyed; else the entry took the bytes of this one
  const dk = cx.drop(kt);
  const insert = `(void)${cx.maps.mapEntry(kt, null, `*(${a[0]})`, `&${k}`, `&${found}`)}`;
  return dk === "0" ? `(${insert}, !${found})` : `(${insert}, ${found} ? (${dk}(&${k}), false) : true)`;
});
method("Set", "remove", "inout", [elem], BOOL, "effect", (a, cx) => {
  const kt = targ(cx.recv);
  const old = cx.scratch(kt);
  const dk = cx.drop(kt);
  const remove = `ic_map_remove(*(${a[0]}), ${probe(cx, kt, cx.tmp(kt, a[1]!))}, &${old}, 0)`;
  return dk === "0" ? remove : `(${remove} ? (${dk}(&${old}), true) : false)`;
});
method("Set", "clear", "inout", [], UNIT, "effect", (a, cx) => `ic_map_clear(*(${a[0]}), ${cx.mapDrop(cx.recv)}, 0)`);

// ---------------------------------------------------------------- Box<T>

stat("Box", "new", [{ own: elem }], "Self", "pure", (a, cx) => {
  const t = targ(cx.ret);
  // the contents are assigned as a T: gcc then copies the fields, not a block of bytes
  const v = cx.tmp(t, a[0]!);
  const box = cx.scratch(cx.ret);
  return `(${box} = ic_alloc(sizeof(${cx.ctype(t)})), *(${cx.ctype(t)} *)${box} = ${v}, ${box})`;
});
