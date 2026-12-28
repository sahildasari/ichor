// Runs a program that came out of the compiler (worker.js) where it can do no harm:
//
//   the page > a sandboxed frame > a worker that holds the program
//
// The frame has an origin of its own, so nothing in it reaches the page, its storage or its cookies.
// Its content policy, which the worker inherits, forbids every request. The worker keeps an endless loop
// away from the page and can be stopped at any moment. All three speak only through messages of text.

export const SECONDS = 30 // of running; waiting for a line that is typed does not count
const TEXT = 1_000_000 // characters of output

/** In the worker, after `$program`: the outside world as the program sees it, and what it says to the page. */
function outside(TEXT) {
  const files = new Map()
  let total = 0, sent = 0, waiting = '', last = 0, answer = null
  const flush = () => {
    if (waiting) postMessage({ text: waiting })
    waiting = ''
    last = performance.now()
  }
  const print = text => {
    total += text.length
    if (total > TEXT) {
      flush()
      postMessage({ over: true })
      throw new Error('too much output')
    }
    waiting += text
    // one message for each text, until there are so many that the page could not keep up
    if (++sent < 5000 || performance.now() - last > 50) flush()
  }
  onmessage = e => answer?.(e.data.line)
  $program({
    out: print, err: print, args: [], env: [], files,
    readLine: () => new Promise(done => { flush(); answer = done; postMessage({ ask: true }) }),
  }).then(status => {
    flush()
    postMessage({ end: status, files: [...files].map(([name, text]) => [name, text.slice(0, 20_000)]) })
  }, e => { flush(); postMessage({ broke: String(e?.message ?? e) }) })
}

/** In the frame: starts the worker and hands messages on, both ways. */
function between() {
  let worker
  const up = message => parent.postMessage(message, '*')
  addEventListener('message', ({ source, data }) => {
    if (source !== parent) return
    if (data.ping) return up({ pong: true })
    if (data.program === undefined) return worker?.postMessage(data)
    worker = new Worker(URL.createObjectURL(new Blob([data.program], { type: 'text/javascript' })))
    worker.onmessage = e => up(e.data)
    worker.onerror = e => { e.preventDefault(); up({ broke: e.message || 'it could not be started' }) }
  })
}

const POLICY = "default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:"
const FRAME = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${POLICY}"><script>(${between})()<\/script>`

/**
 * Runs `js`, the text of a function that takes `$host` (runtime/js/rt.js and the program).
 * text(s): it printed this. ask(): it waits for a line, to be given with `answer(line or null)`.
 * end({ status, files } or { stopped: why }): once, at the end.
 */
export function run(js, { text, ask, end }) {
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.hidden = true
  frame.title = 'The running program'
  let left = SECONDS * 1000, asked = false, alive = performance.now(), before = alive, over = false
  const down = message => frame.contentWindow?.postMessage(message, '*')
  const finish = result => {
    if (over) return
    over = true
    clearInterval(clock)
    removeEventListener('message', hear)
    frame.remove() // ends the worker too
    end(result)
  }
  const hear = ({ source, data }) => {
    if (source !== frame.contentWindow || source === null) return
    alive = performance.now()
    if (data.text !== undefined) text(data.text)
    else if (data.ask) { asked = true; ask() }
    else if (data.end !== undefined) finish({ status: data.end, files: data.files })
    else if (data.over) finish({ stopped: `it printed more than ${TEXT.toLocaleString('en')} characters` })
    else if (data.broke !== undefined) finish({ broke: data.broke })
  }
  const clock = setInterval(() => {
    const now = performance.now(), passed = Math.min(now - before, 1000) // a page in the background gets few ticks
    before = now
    if (!asked) left -= passed
    if (left <= 0) return finish({ stopped: `it ran for ${SECONDS} seconds, which is the limit here` })
    // the browser ends a frame that takes too much memory, and says nothing about it
    alive += Math.max(0, passed < 1000 ? 0 : now - alive - 1000)
    if (now - alive > 5000) return finish({ stopped: 'the browser ended it, probably because it used too much memory' })
    down({ ping: true })
  }, 250)
  addEventListener('message', hear)
  frame.onload = () => down({ program: `const $program = function ($host) {\n${js}\n};\n(${outside})(${TEXT})` })
  frame.srcdoc = FRAME
  document.body.append(frame)
  return {
    stop: () => finish({ stopped: 'you stopped it' }),
    answer: line => { asked = false; down({ line }) },
  }
}
