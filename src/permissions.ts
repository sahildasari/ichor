// Every package a program uses reaches no more than `ichor.toml` grants it (SPEC.md §4 "Packages").

import { auditPackage, notAllowed } from "./audit.ts";
import type { Diagnostics } from "./diag.ts";
import type { PackageSet } from "./modules.ts";
import type { Program } from "./types.ts";

export function checkPermissions(program: Program, packages: PackageSet, diags: Diagnostics): void {
  const names = new Set(program.modules.map((m) => m.pkg).filter((p) => p !== null));
  for (const name of names) {
    const told = new Set<string>();
    for (const a of notAllowed(auditPackage(program, name), packages.allowed(name))) {
      const what = `${a.iface}.${a.method}`;
      if (told.has(what)) continue;
      told.add(what);
      diags.error(
        "E0513",
        `the package \`${name}\` reaches \`${what}\`, which it has no permission for`,
        a.span,
        `in \`${a.path.join(" > ")}\`; if that is fine, run \`ichor add\` to allow it`,
      );
    }
  }
}
