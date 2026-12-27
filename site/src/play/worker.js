// Checks one program at a time, away from the page, so that a slow check never blocks typing.

import { checkFile } from './compiler/frontend.js'
import { renderDiagnostic } from './compiler/diag.js'
import { setDisk } from './compiler/files.js'
import { STD } from './std.js'

/** What `ichor check main.ic` finds in this text. */
export function check(text) {
  setDisk(new Map([...STD, ['/main.ic', text]]))
  try {
    const { diags } = checkFile('main.ic', 'check', '/std')
    return diags.list.map(d => {
      const at = d.span && d.span.file.path === 'main.ic' ? d.span.file.lineCol(d.span.start) : null
      return { severity: d.severity, code: d.code, message: d.message, hint: d.label, text: renderDiagnostic(d),
        line: at?.line ?? 0, col: at?.col ?? 0, start: at ? d.span.start : 0, end: at ? d.span.end : 0 }
    }).sort((a, b) => a.start - b.start)
  } catch (e) {
    // a browser gives a worker a small stack, and the checker is recursive
    const deep = /call stack|recursion/i.test(e.message)
    return [{ severity: 'error', code: '', message: deep ? 'this program is nested too deeply to check in a browser' : `the checker failed: ${e.message}`,
      hint: deep ? 'the installed `ichor check` has more room' : 'this is a bug in Ichor, not in your program', text: '', line: 0, col: 0, start: 0, end: 0 }]
  }
}

if (typeof self !== 'undefined' && typeof document === 'undefined') {
  self.onmessage = ({ data: { id, text } }) => self.postMessage({ id, found: check(text) })
}
