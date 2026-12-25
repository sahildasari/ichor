// Turns Ichor source and compiler output into HTML at build time.

const KEYWORDS = new Set(('fn let var if else match for in while loop break continue return struct enum trait impl ' +
  'interface uses with raise catch import pub as const test prop assert defer own inout self Self true false ' +
  'deriving type group spawn gather first where try').split(' '))
const BLOCK_ONLY = new Set(['group', 'gather', 'first'])

export const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** Splits source into [class, text] pairs: k keyword, s string, c comment, '' anything else. */
function tokens(src) {
  const out = []
  const put = (cls, text) => { if (text) out.push([cls, text]) }
  let i = 0
  const code = closing => {
    while (i < src.length) {
      const ch = src[i], rest = src.slice(i)
      let m
      if (closing && ch === '}') return
      if (rest.startsWith('//')) { m = rest.match(/^.*/)[0]; put('c', m); i += m.length }
      else if (rest.startsWith('/*')) {
        let depth = 0, j = i
        do {
          if (src.startsWith('/*', j)) { depth++; j += 2 } else if (src.startsWith('*/', j)) { depth--; j += 2 } else j++
        } while (depth && j < src.length)
        put('c', src.slice(i, j)); i = j
      }
      else if ((m = rest.match(/^r"[^"]*"/)) || (m = rest.match(/^'(\\u\{[^}]*\}|\\.|[^\\'])'/))) { put('s', m[0]); i += m[0].length }
      else if (ch === '"') string()
      else if ((m = rest.match(/^[A-Za-z_]\w*/))) {
        const w = m[0], after = src.slice(i + w.length), before = src[i - 1]
        put(KEYWORDS.has(w) && before !== '.' && (!BLOCK_ONLY.has(w) || /^\s*\{/.test(after)) ? 'k' : '', w)
        i += w.length
      }
      else if (closing && ch === '{') { put('', '{'); i++; code(true); put('', '}'); i++ }
      else { put('', ch); i++ }
    }
  }
  const string = () => {
    let from = i++
    while (i < src.length && src[i] !== '"') {
      if (src[i] === '\\') i += 2
      else if (src[i] === '{') {
        put('s', src.slice(from, i)); put('', '{'); i++
        code(true)
        put('', '}'); from = ++i
      } else i++
    }
    put('s', src.slice(from, ++i))
  }
  code(false)
  return out
}

/**
 * Highlights source, one <span class="l"> per line.
 * marks: [{ line, col, len, cls }], 1-based, wrapped in <mark class=cls>; lines: Map line -> class.
 */
export function highlight(src, { marks = [], lines = new Map() } = {}) {
  const rows = [[]]
  for (const [cls, text] of tokens(src.replace(/\n$/, ''))) {
    text.split('\n').forEach((part, i) => {
      if (i) rows.push([])
      if (part) rows.at(-1).push([cls, part])
    })
  }
  return rows.map((row, n) => {
    const here = marks.filter(m => m.line === n + 1)
    let col = 1, html = '', open = null
    for (const [cls, text] of row) {
      let from = 0
      const flush = to => {
        if (to > from) html += cls ? `<i class="${cls}">${esc(text.slice(from, to))}</i>` : esc(text.slice(from, to))
        from = to
      }
      for (let k = 0; k <= text.length; k++) {
        if (open && col + k === open.col + open.len) { flush(k); html += '</mark>'; open = null }
        const start = k < text.length && here.find(m => m.col === col + k)
        if (start) { flush(k); html += `<mark class="${start.cls}">`; open = start }
      }
      flush(text.length)
      col += text.length
    }
    if (open) html += '</mark>'
    const cls = lines.get(n + 1)
    return `<span class="l${cls ? ' ' + cls : ''}">${html || ' '}</span>`
  }).join('')
}

/** Where the diagnostics in `output` point: [{ line, col, len }]. */
export function spans(output) {
  const out = []
  for (const m of output.matchAll(/--> \S+?:(\d+):(\d+)\n *\|\n.*\n *\| *(\^+)/g)) {
    out.push({ line: +m[1], col: +m[2], len: m[3].length, cls: 'bad' })
  }
  return out
}

/** Compiler or program output. `docs` is the relative path to the docs, for links from error codes. */
export function terminal(output, docs) {
  return output.replace(/\n$/, '').split('\n').map(line => {
    let m
    if ((m = line.match(/^error\[(E\d+)\](.*)$/))) {
      return `<span class="l e">error[<a href="${docs}diagnostics.html#${m[1].toLowerCase()}">${m[1]}</a>]${esc(m[2])}</span>`
    }
    if ((m = line.match(/^( *\| *)(\^+)( (.*))?$/))) {
      return `<span class="l h"><span>${m[1]}<b>${m[2]}</b> </span>${m[4] ? `<span class="hint">${esc(m[4])}</span>` : ''}</span>`
    }
    return `<span class="l${/^(error:|FAIL|panic:|tests:)/.test(line) ? ' e' : ''}">${esc(line) || ' '}</span>`
  }).join('')
}
