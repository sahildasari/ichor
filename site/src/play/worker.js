// Checks one program at a time, and turns it into JavaScript to run. Away from the page, so that a
// slow check never blocks typing.

import { checkFile } from './compiler/frontend.js'
import { renderDiagnostic } from './compiler/diag.js'
import { emitJs, Unsupported } from './compiler/emit_js.js'
import { setDisk } from './compiler/files.js'
import { RUNTIME } from './runtime.js'
import { STD } from './std.js'

function front(text, mode) {
  setDisk(new Map([...STD, ['/main.ic', text]]))
  return checkFile('main.ic', mode, '/std')
}

/** What the page needs to know of an error found in main.ic, or in the standard library while it checked main.ic. */
function shown(d) {
  const at = d.span && d.span.file.path === 'main.ic' ? d.span.file.lineCol(d.span.start) : null
  return { severity: d.severity, code: d.code, message: d.message, hint: d.label, text: renderDiagnostic(d),
    line: at?.line ?? 0, col: at?.col ?? 0, start: at ? d.span.start : 0, end: at ? d.span.end : 0 }
}

/** An error that is not about a rule of the language. */
const other = (message, hint, line = 0) => ({ severity: 'error', code: '', message, hint, text: '', line, col: line && 1, start: 0, end: 0 })

function failed(e, what) {
  // a browser gives a worker a small stack, and the checker is recursive
  const deep = /call stack|recursion/i.test(e.message)
  return deep ? other(`this program is nested too deeply to ${what} in a browser`, 'the installed `ichor` has more room')
    : other(`the compiler failed: ${e.message}`, 'this is a bug in Ichor, not in your program')
}

/** What `ichor check main.ic` finds in this text, and whether the program has a `main` and tests. */
export function look(text) {
  try {
    const { diags, ast } = front(text, 'check')
    const has = (...kinds) => !!ast?.items.some(i => kinds.includes(i.kind))
    return { found: diags.list.map(shown).sort((a, b) => a.start - b.start),
      main: !!ast?.items.some(i => i.kind === 'Fn' && i.name.name === 'main'), tests: has('Test', 'Prop') }
  } catch (e) {
    return { found: [failed(e, 'check')], main: false, tests: false }
  }
}

export const check = text => look(text).found

/** The program as JavaScript, for `ichor run` or `ichor test`: { js }, or { found } if it cannot run. */
export function compile(text, mode) {
  try {
    const { diags, program } = front(text, mode)
    if (diags.hasErrors()) return { found: diags.list.map(shown) }
    return { js: RUNTIME + '\n' + emitJs(program, mode) }
  } catch (e) {
    if (!(e instanceof Unsupported)) return { found: [failed(e, 'run')] }
    const inside = e.span.file.path === 'main.ic'
    return { found: [other(e.message, 'the installed `ichor` runs it', inside ? e.span.file.lineCol(e.span.start).line : 0)] }
  }
}

if (typeof self !== 'undefined' && typeof document === 'undefined') {
  self.onmessage = ({ data: { id, text, mode } }) => self.postMessage({ id, mode, ...(mode ? compile(text, mode) : look(text)) })
}
