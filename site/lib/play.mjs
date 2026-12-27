// The page where a program is checked in the browser. The checker is the compiler's own front end:
// its TypeScript with the types removed, one module for each source file, and src/files.ts (the only
// part that touches the disk) replaced by site/src/play/files.js.

import { mkdirSync, copyFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { esc } from './ichor.mjs'

const SITE = join(dirname(fileURLToPath(import.meta.url)), '..')
const ROOT = join(SITE, '..')

const IMPORT = /^((?:import|export)[^"]*"\.\/)(\w+)\.ts"/gm

/** Writes the checker and the page's scripts into `dir`. Returns the names of the compiler's modules. */
export function writeChecker(dir) {
  mkdirSync(join(dir, 'compiler'), { recursive: true })
  const done = new Set()
  const add = name => {
    if (done.has(name)) return
    done.add(name)
    if (name === 'files') return copyFileSync(join(SITE, 'src/play/files.js'), join(dir, 'compiler/files.js'))
    const js = stripTypeScriptTypes(readFileSync(join(ROOT, 'src', name + '.ts'), 'utf8'))
    if (/^import[^"]*"node:|\bprocess\./m.test(js)) throw new Error(`src/${name}.ts is part of the checker, so it cannot use Node: go through src/files.ts`)
    writeFileSync(join(dir, 'compiler', name + '.js'), js.replace(IMPORT, '$1$2.js"'))
    for (const [, , next] of js.matchAll(IMPORT)) add(next)
  }
  add('frontend')
  const std = readdirSync(join(ROOT, 'std')).filter(f => f.endsWith('.ic')).map(f => ['/std/' + f, readFileSync(join(ROOT, 'std', f), 'utf8')])
  writeFileSync(join(dir, 'std.js'), `export const STD = ${JSON.stringify(std)}\n`)
  for (const f of ['worker.js', 'play.js']) copyFileSync(join(SITE, 'src/play', f), join(dir, f))
  copyFileSync(join(SITE, 'lib/ichor.mjs'), join(dir, 'ichor.js'))
  return [...done]
}

/** The first program under each of these headings of docs/diagnostics.md, with what is wrong with it. */
const MISTAKES = ['E0401', 'E0411', 'E0502', 'E0510', 'E0320', 'E0310', 'E0105']
export function mistakes(markdown) {
  return MISTAKES.map(code => {
    const m = markdown.match(new RegExp(`^### ${code} — (.*)\\n(?:(?!^###)[\\s\\S])*?^\`\`\`ichor\\n([\\s\\S]*?)^\`\`\``, 'm'))
    if (!m) throw new Error(`docs/diagnostics.md has no program for ${code}`)
    return { id: code.toLowerCase(), label: `${code}: ${m[1].replace(/`/g, '')}`, text: m[2] }
  })
}

/**
 * programs: [{ id, label, text, output }], the ones with an output first in the menu.
 * reasons: error code to its entry in the documentation, as HTML.
 */
export function playPage({ programs, reasons, modules }) {
  const option = p => `<option value="${p.id}">${esc(p.label)}</option>`
  const data = JSON.stringify({ programs, reasons }).replace(/</g, '\\u003c')
  return `<div class="tryit">
<div class="intro"><h1>Try it</h1>
<p>Edit a program and see what the compiler says. It is the real checker, running in this page: your text is not sent anywhere. The page checks programs and does not run them, because that takes a C compiler. <a href="../docs/getting-started.html">Install Ichor</a> to run them.</p>
<p class="menu"><label for="program">Program</label> <select id="program"><optgroup label="Examples">${programs.filter(p => p.output !== undefined).map(option).join('')}</optgroup><optgroup label="Mistakes to fix">${programs.filter(p => p.output === undefined).map(option).join('')}</optgroup></select> <button type="button" id="reset" disabled>Undo all edits</button></p></div>
<noscript><p>This page needs JavaScript.</p></noscript>
<div class="edit"><pre aria-hidden="true" id="paint"></pre><textarea id="text" aria-label="Program text" aria-describedby="state" spellcheck="false" autocomplete="off" autocapitalize="off" wrap="off"></textarea></div>
<div class="found"><h2 id="state" role="status">Loading the checker</h2><div id="list"></div></div>
</div>
<script type="application/json" id="data">${data}</script>
${modules.map(m => `<link rel="modulepreload" href="compiler/${m}.js">`).join('')}`
}
