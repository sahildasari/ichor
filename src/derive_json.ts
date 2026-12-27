// `deriving Json` (SPEC.md §12, `std.json`): writes the `impl JsonType` of a struct or enum.
//
// The impl is ordinary Ichor source, parsed here and then checked, ownership-checked and
// compiled like an impl written by hand, so nothing about it has to be trusted. It names
// `std.json` through an alias that no program can write, and calls the `__` functions at the
// end of std/json.ic. Every node gets the span of the word `Json` in the `deriving` list.

import type * as A from "./ast.ts";
import type { Span } from "./diag.ts";
import { Diagnostics, SourceFile, ice } from "./diag.ts";
import { parseSource } from "./parser.ts";

type Nominal = Extract<A.Item, { kind: "Struct" | "Enum" }>;
type ImplItem = Extract<A.Item, { kind: "Impl" }>;

/** The module alias of `std.json` in generated code; `$` cannot be part of a written name. */
export const JSON_ALIAS = "$json";
/** Stands for the alias in the text below, which has to go through the lexer. */
const J = "json__derive__alias";

function structImpl(item: Extract<Nominal, { kind: "Struct" }>): [string, string] {
  const names = item.fields.map((f) => f.name.name);
  const to = [`var out = ${J}.__members()`, ...names.map((n) => `${J}.__put(&out, "${n}", self.${n})`), `${J}.__object(out)`];
  const from = [`${J}.__expect_object(value)?`, `${item.name.name} { ${names.map((n) => `${n}: ${J}.__field(value, "${n}")?`).join(", ")} }`];
  return [to.join("\n"), from.join("\n")];
}

function enumImpl(item: Extract<Nominal, { kind: "Enum" }>): [string, string] {
  const to: string[] = [];
  const from: string[] = [];
  for (const v of item.variants) {
    const name = v.name.name;
    const path = `${item.name.name}.${name}`;
    const n = v.fields.length;
    const xs = v.fields.map((_, i) => `x${i}`);
    if (v.shape === "unit") {
      to.push(`${path} => ${J}.__variant("${name}"),`);
      from.push(`"${name}" => {\n${J}.__no_contents(value, "${name}")?\n${path}\n}`);
    } else if (v.shape === "struct") {
      const fields = v.fields.map((f) => f.name!.name);
      to.push(
        `${path} { ${fields.map((f, i) => `${f}: x${i}`).join(", ")} } => {`,
        `var out = ${J}.__members()`,
        ...fields.map((f, i) => `${J}.__put(&out, "${f}", x${i})`),
        `${J}.__variant_with("${name}", ${J}.__object(out))\n}`,
      );
      from.push(
        `"${name}" => {\n${J}.__contents_object(value, "${name}")?`,
        `${path} { ${fields.map((f) => `${f}: ${J}.__contents_field(value, "${name}", "${f}")?`).join(", ")} }\n}`,
      );
    } else if (n === 1) {
      to.push(`${path}(x0) => ${J}.__variant_with("${name}", ${J}.__value(x0)),`);
      from.push(`"${name}" => ${path}(${J}.__contents(value, "${name}")?),`);
    } else {
      to.push(`${path}(${xs.join(", ")}) => ${J}.__variant_with("${name}", ${J}.__array([${xs.map((x) => `${J}.__value(${x})`).join(", ")}])),`);
      from.push(`"${name}" => ${path}(${xs.map((_, i) => `${J}.__contents_element(value, "${name}", ${i}, ${n})?`).join(", ")}),`);
    }
  }
  const names = item.variants.map((v) => `\`${v.name.name}\``);
  const listed = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]!}`;
  from.push(`_ => raise ${J}.__unknown(tag, "${listed}"),`);
  return [`match self {\n${to.join("\n")}\n}`, `let tag = ${J}.__tag(value)?\nmatch tag {\n${from.join("\n")}\n}`];
}

/** Gives every node the span `span` and turns the stand-in alias into the real one. */
function adopt(node: unknown, span: Span): void {
  if (Array.isArray(node)) {
    for (const x of node) adopt(x, span);
    return;
  }
  if (node === null || typeof node !== "object") return;
  const o = node as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (key === "span" || key === "selfSpan") {
      if (o[key] !== null) o[key] = span;
    } else if (key === "name" && o[key] === J) o[key] = JSON_ALIAS;
    else adopt(o[key], span);
  }
}

/** The impl that `deriving Json` on `item` stands for; an enum must have at least one variant. */
export function jsonImpl(item: Nominal, span: Span): ImplItem {
  const [to, from] = item.kind === "Struct" ? structImpl(item) : enumImpl(item);
  const params = item.generics.map((g) => g.name.name);
  const self = item.name.name + (params.length > 0 ? `<${params.join(", ")}>` : "");
  const bounds = params.length > 0 ? `<${params.map((p) => `${p}: ${J}.JsonType`).join(", ")}>` : "";
  const text = `impl${bounds} ${J}.JsonType for ${self} {
fn to_json(self) -> ${J}.Json {
${to}
}
fn from_json(value: ${J}.Json) -> ${self} ! ${J}.DecodeError {
${from}
}
}
`;
  const diags = new Diagnostics();
  const impl = parseSource(new SourceFile("deriving Json", text), diags).items[0];
  if (diags.hasErrors() || impl === undefined || impl.kind !== "Impl") return ice(`deriving Json for ${self} does not parse:\n${text}`);
  adopt(impl, span);
  // the type's own bounds (`T: Hash`) hold for its impl as well
  impl.generics.forEach((g, i) => g.bounds.push(...item.generics[i]!.bounds));
  return impl;
}
