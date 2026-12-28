// The page where a program is checked and run in the browser. The checker is the compiler's own front
// end, and src/emit_js.ts makes JavaScript of the program: their TypeScript with the types removed,
// one module for each source file, and src/files.ts (the only part that touches the disk) replaced by
// site/src/play/files.js.

import { mkdirSync, copyFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { esc } from './ichor.mjs'

const SITE = join(dirname(fileURLToPath(import.meta.url)), '..')
const ROOT = join(SITE, '..')

const IMPORT = /^((?:import|export)[^"]*"\.\/)(\w+)\.ts"/gm

/** Writes the compiler and the page's scripts into `dir`. Returns the names of the compiler's modules. */
export function writeChecker(dir) {
  mkdirSync(join(dir, 'compiler'), { recursive: true })
  const done = new Set()
  const add = name => {
    if (done.has(name)) return
    done.add(name)
    if (name === 'files') return copyFileSync(join(SITE, 'src/play/files.js'), join(dir, 'compiler/files.js'))
    const js = stripTypeScriptTypes(readFileSync(join(ROOT, 'src', name + '.ts'), 'utf8'))
    if (/^import[^"]*"node:|\bprocess\./m.test(js)) throw new Error(`src/${name}.ts is part of the website, so it cannot use Node: go through src/files.ts`)
    writeFileSync(join(dir, 'compiler', name + '.js'), js.replace(IMPORT, '$1$2.js"'))
    for (const [, , next] of js.matchAll(IMPORT)) add(next)
  }
  add('frontend')
  add('emit_js')
  const std = readdirSync(join(ROOT, 'std')).filter(f => f.endsWith('.ic')).map(f => ['/std/' + f, readFileSync(join(ROOT, 'std', f), 'utf8')])
  writeFileSync(join(dir, 'std.js'), `export const STD = ${JSON.stringify(std)}\n`)
  writeFileSync(join(dir, 'runtime.js'), `export const RUNTIME = ${JSON.stringify(readFileSync(join(ROOT, 'runtime/js/rt.js'), 'utf8'))}\n`)
  for (const f of ['worker.js', 'play.js', 'sandbox.js']) copyFileSync(join(SITE, 'src/play', f), join(dir, f))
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

/** The exercises, without the one on `prop`, which does not run in the browser. */
export function exercises() {
  const at = join(ROOT, 'exercises')
  return readdirSync(at).filter(f => f.endsWith('.ic')).sort().map(f => ({ id: 'exercise-' + f.slice(0, 2), label: f, text: readFileSync(join(at, f), 'utf8').replace(/ +Run: .*/, '') }))
    .filter(p => !/^prop /m.test(p.text))
}

/**
 * groups: [title, [{ id, label, text }]], in the order of the menu.
 * reasons: error code to its entry in the documentation, as HTML.
 */
export function playPage({ groups, reasons, modules }) {
  const option = p => `<option value="${p.id}">${esc(p.label)}</option>`
  const data = JSON.stringify({ programs: groups.flatMap(g => g[1]), reasons }).replace(/</g, '\\u003c')
  return `<div class="tryit">
<div class="intro"><h1>Try it</h1>
<p>Edit a program and run it. The compiler works inside this page, so your text is not sent anywhere. The program runs in a sandbox without a network, and its files are in memory. It is slower here than <a href="../docs/getting-started.html">installed</a>, where Ichor makes machine code.</p>
<details><summary>What is different here</summary><ul>
<li>Files are in memory and empty at the start of every run. What a program leaves is shown below its output.</li>
<li><code>Net</code> refuses every request, and <code>Env</code> is empty.</li>
<li>A run ends after 30 seconds, not counting the time it waits for you to type, after a million characters of output, or when a list or a map grows beyond 8 million elements.</li>
<li><code>prop</code> tests, <code>--record</code> and packages need the installed <code>ichor</code>.</li>
<li>Calls can nest less deeply before the stack overflows, and the last digits of functions like <code>sin</code> can differ.</li>
</ul></details>
<div class="menu"><label for="program">Program</label> <select id="program"><option value="" hidden>From a link</option>${groups.map(([title, programs]) => `<optgroup label="${title}">${programs.map(option).join('')}</optgroup>`).join('')}</select>
<button type="button" id="run" class="main" disabled title="Ctrl+Enter">Run</button> <button type="button" id="test" hidden>Run the tests</button> <button type="button" id="stop" hidden>Stop</button>
<span class="more"><button type="button" id="reset" disabled>Undo all edits</button> <button type="button" id="share">Copy a link to this program</button></span></div></div>
<noscript><p>This page needs JavaScript.</p></noscript>
<div class="edit"><pre aria-hidden="true" id="paint"></pre><textarea id="text" aria-label="Program text" aria-describedby="state" spellcheck="false" autocomplete="off" autocapitalize="off" wrap="off"></textarea></div>
<div class="found"><h2 id="state" role="status">Loading the compiler</h2><div id="list"></div>
<div id="ran" hidden><h2 id="how" role="status"></h2><pre class="term" id="output" tabindex="0" aria-label="Output"></pre>
<form id="ask" hidden><label for="line">The program waits for a line</label><input id="line" autocomplete="off" autocapitalize="off" spellcheck="false"><button type="submit">Enter</button><button type="button" id="eof">End the input</button></form>
<div id="files"></div></div></div>
</div>
<script type="application/json" id="data">${data}</script>
${modules.map(m => `<link rel="modulepreload" href="compiler/${m}.js">`).join('')}`
}
