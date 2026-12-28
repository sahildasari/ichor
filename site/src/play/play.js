import { highlight } from './ichor.js'
import { run } from './sandbox.js'

const { programs, reasons } = JSON.parse(document.getElementById('data').textContent)
const $ = id => document.getElementById(id)
const text = $('text'), paint = $('paint'), state = $('state'), list = $('list'), menu = $('program'), reset = $('reset')
const running = $('run'), testing = $('test'), stop = $('stop'), ran = $('ran'), how = $('how'), output = $('output'), ask = $('ask'), files = $('files'), share = $('share')
const PATIENCE = 10_000 // a check takes well under a second; after this many ms the checker is started again

let current = programs[0], found = [], worker, id = 0, timer = 0, watchdog = 0
let checking = true, wanted = null // a check is under way; what to do when it finds no errors
let program = null, order = 0 // the running program; the number of the last one that was started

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
  worker.onmessage = ({ data }) => {
    if (data.mode) return data.id === order && launch(data)
    if (data.id === id) { clearTimeout(watchdog); show(data) }
  }
  worker.onerror = () => { clearTimeout(watchdog); say('The compiler could not be loaded') }
}

function check() {
  id++
  clearTimeout(watchdog)
  watchdog = setTimeout(() => { start(); found = []; list.replaceChildren(); checking = false; say('Stopped: this check took too long') }, PATIENCE)
  worker.postMessage({ id, text: text.value })
}

const say = message => { state.textContent = message }

function show(result) {
  found = result.found
  checking = false
  draw()
  const errors = found.filter(d => d.severity === 'error').length, warnings = found.length - errors
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
  running.disabled = errors > 0 || !result.main
  testing.hidden = !result.tests
  testing.disabled = errors > 0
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
  if (wanted) go(wanted)
  wanted = null
}

function select(d) {
  text.focus()
  text.setSelectionRange(d.start, d.end)
  const line = parseFloat(getComputedStyle(text).lineHeight)
  text.scrollTop = (d.line - 4) * line
}

// --- running ---------------------------------------------------------------------------------------

/** Has the program compiled as it is now; `launch` goes on when that is done. */
function go(mode) {
  if (mode === 'any' && !checking) mode = running.disabled ? 'test' : 'run'
  if (!checking && (mode === 'run' ? running.disabled : testing.hidden || testing.disabled)) return
  program?.stop()
  forget()
  if (checking) return void (wanted = mode) // `show` calls again
  ran.hidden = false
  how.textContent = 'Compiling'
  worker.postMessage({ id: ++order, text: text.value, mode })
}

/** Takes the output away. */
function forget() {
  order++
  output.replaceChildren()
  files.replaceChildren()
  how.textContent = ''
  output.hidden = ran.hidden = true
}

function launch({ js, found, mode }) {
  if (!js) {
    how.textContent = 'It cannot run here'
    const d = found[0]
    return files.replaceChildren(el('p', { className: 'message', textContent: (d.line ? `line ${d.line}: ` : '') + d.message }), el('p', { textContent: d.hint ?? '' }))
  }
  how.textContent = 'Running'
  running.hidden = true
  stop.hidden = false
  if (innerWidth <= 860) ran.scrollIntoView({ block: 'nearest' }) // there it is below the text
  let waiting = '', frame = 0
  const print = () => {
    frame = 0
    const low = output.scrollHeight - output.scrollTop - output.clientHeight < 40
    output.hidden = false
    output.append(waiting)
    waiting = ''
    if (low) output.scrollTop = output.scrollHeight
  }
  const say = text => { waiting += text; frame ||= setTimeout(print, 16) }
  program = run(js, {
    text: say,
    ask: () => { print(); how.textContent = 'Waiting for input'; ask.hidden = false; $('line').focus() },
    end: ({ status, files: left = [], stopped, broke }) => {
      program = null
      clearTimeout(frame)
      if (waiting) print()
      running.hidden = false
      stop.hidden = ask.hidden = true
      how.textContent = stopped ? `Stopped: ${stopped}` : broke !== undefined ? `Ichor failed: ${broke}. This is a bug in Ichor, not in your program`
        : mode === 'test' ? (status === 0 ? 'All tests passed' : status === 1 ? 'A test failed' : `Ended with exit status ${status}`)
        : status === 70 ? 'The program panicked, exit status 70' : status ? `Ended with exit status ${status}` : output.hidden ? 'Done, and it printed nothing' : 'Output'
      if (left.length) files.replaceChildren(el('h3', { textContent: 'Files it left' }), ...left.map(([name, text]) =>
        el('details', {}, el('summary', { textContent: name }), el('pre', { className: 'term', tabIndex: 0, textContent: text }))))
    },
  })
  const answer = line => {
    ask.hidden = true
    how.textContent = 'Running'
    if (line !== null) say(line + '\n')
    $('line').value = ''
    program?.answer(line)
  }
  ask.onsubmit = e => { e.preventDefault(); answer($('line').value) }
  $('eof').onclick = () => answer(null)
}

// --- a link that holds the program: #code= and the text, deflated, in base64 -----------------------------

const through = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer())
async function link(program) {
  const bytes = await through(new TextEncoder().encode(program), new CompressionStream('deflate-raw'))
  return '#code=' + btoa(Array.from(bytes, b => String.fromCharCode(b)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
async function linked(hash) {
  const bytes = Uint8Array.from(atob(hash.slice(6).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
  return new TextDecoder('utf-8', { fatal: true }).decode(await through(bytes, new DecompressionStream('deflate-raw')))
}

// The text as it is, kept in this tab until it is closed: a program can take so much memory that the browser ends the page.
const keep = () => { try { sessionStorage.setItem('ichor', JSON.stringify([location.hash, text.value])) } catch { /* not allowed here */ } }
const kept = () => { try { const [hash, text] = JSON.parse(sessionStorage.getItem('ichor')); return hash === location.hash ? text : null } catch { return null } }

/** Opens what the address names: a program of the menu, one from a link, or else the first. Never runs it. */
async function arrive() {
  if (location.hash.startsWith('#code=')) {
    try { return open({ id: '', text: await linked(location.hash) }) } catch { share.textContent = 'This link is damaged' }
  }
  open(programs.find(p => p.id === location.hash.slice(1)) ?? programs[0])
}

function open(p) {
  program?.stop()
  forget()
  current = p
  menu.value = p.id
  text.value = p.text
  text.scrollTop = text.scrollLeft = 0
  changed()
}

function changed() {
  checking = true
  wanted = null
  reset.disabled = text.value === current.text
  found = []
  draw()
  clearTimeout(timer)
  timer = setTimeout(() => { keep(); check() }, 150)
}

text.addEventListener('input', changed)
text.addEventListener('scroll', scroll)
text.addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); return go('any') }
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
running.addEventListener('click', () => go('run'))
testing.addEventListener('click', () => go('test'))
stop.addEventListener('click', () => program?.stop())
share.addEventListener('click', async () => {
  history.replaceState(null, '', await link(text.value))
  try { await navigator.clipboard.writeText(location.href); share.textContent = 'Copied' } catch { share.textContent = 'The link is in the address bar' }
  setTimeout(() => { share.textContent = 'Copy a link to this program' }, 2500)
})
addEventListener('hashchange', arrive)

start()
const before = kept()
await arrive()
if (before !== null && before !== text.value) {
  text.value = before
  changed()
}
