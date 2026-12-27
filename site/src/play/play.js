import { highlight } from './ichor.js'

const { programs, reasons } = JSON.parse(document.getElementById('data').textContent)
const $ = id => document.getElementById(id)
const text = $('text'), paint = $('paint'), state = $('state'), list = $('list'), menu = $('program'), reset = $('reset')
const PATIENCE = 10_000 // a check takes well under a second; after this many ms the checker is started again

let current = programs[0], found = [], worker, id = 0, timer = 0, watchdog = 0

const el = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props)
  e.append(...children)
  return e
}

/** Colours the text that lies under the transparent letters of the textarea. */
function draw() {
  const marks = []
  for (const d of found) {
    if (!d.line) continue
    const line = text.value.split('\n')[d.line - 1] ?? ''
    marks.push({ line: d.line, col: d.col, len: Math.max(1, Math.min(d.end - d.start, line.length - d.col + 1)), cls: d.severity === 'error' ? 'bad' : 'odd' })
  }
  paint.innerHTML = highlight(text.value + '\n ', { marks })
  text.style.height = paint.style.height = ''
  scroll()
}
const scroll = () => { paint.scrollTop = text.scrollTop; paint.scrollLeft = text.scrollLeft }

function start() {
  worker?.terminate()
  worker = new Worker(new URL('worker.js', import.meta.url), { type: 'module' })
  worker.onmessage = e => { if (e.data.id === id) { clearTimeout(watchdog); show(e.data.found) } }
  worker.onerror = () => { clearTimeout(watchdog); say('The checker could not be loaded') }
}

function check() {
  id++
  clearTimeout(watchdog)
  watchdog = setTimeout(() => { start(); found = []; list.replaceChildren(); say('Stopped: this check took too long') }, PATIENCE)
  worker.postMessage({ id, text: text.value })
}

const say = message => { state.textContent = message }

function show(result) {
  found = result
  draw()
  const errors = found.filter(d => d.severity === 'error').length, warnings = found.length - errors
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
  say(errors ? count(errors, 'error') : warnings ? count(warnings, 'warning') : 'No errors')
  list.replaceChildren(...found.map((d, i) => {
    const box = el('section')
    const go = d.line ? el('button', { type: 'button', textContent: `line ${d.line}`, onclick: () => select(d) }) : ''
    box.append(el('p', { className: 'code' }, d.code ? `${d.severity} ${d.code} ` : d.severity + ' ', go), el('p', { className: 'message', textContent: d.message }))
    if (d.hint) box.append(el('p', { textContent: d.hint }))
    if (reasons[d.code] && found.findIndex(o => o.code === d.code) === i) {
      box.append(el('details', { open: found.length === 1 }, el('summary', { textContent: `What ${d.code} means` }), el('div', { innerHTML: reasons[d.code] })))
    }
    return box
  }))
  if (!errors && current.output !== undefined && text.value === current.text) {
    list.append(el('p', { textContent: 'It prints this. The output was recorded earlier, not made by this page:' }), el('pre', { className: 'term', tabIndex: 0, textContent: current.output }))
  }
}

function select(d) {
  text.focus()
  text.setSelectionRange(d.start, d.end)
  const line = parseFloat(getComputedStyle(text).lineHeight)
  text.scrollTop = (d.line - 4) * line
}

function open(p) {
  current = p
  menu.value = p.id
  text.value = p.text
  text.scrollTop = text.scrollLeft = 0
  changed()
}

function changed() {
  reset.disabled = text.value === current.text
  found = []
  draw()
  clearTimeout(timer)
  timer = setTimeout(check, 150)
}

text.addEventListener('input', changed)
text.addEventListener('scroll', scroll)
text.addEventListener('keydown', e => {
  // a new line starts below the first letter of the one before it, or one step further in after `{`
  if (e.key !== 'Enter' || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  const line = text.value.slice(0, text.selectionStart).split('\n').pop()
  const indent = line.match(/^ */)[0] + (/[{([]\s*$/.test(line) ? '    ' : '')
  if (!indent) return
  e.preventDefault()
  document.execCommand('insertText', false, '\n' + indent) // the only way that keeps the browser's undo
})
menu.addEventListener('change', () => {
  history.replaceState(null, '', '#' + menu.value)
  open(programs.find(p => p.id === menu.value))
})
reset.addEventListener('click', () => { open(current); text.focus() })
const named = () => programs.find(p => p.id === location.hash.slice(1))
addEventListener('hashchange', () => { if (named()) open(named()) })

start()
open(named() ?? programs[0])
