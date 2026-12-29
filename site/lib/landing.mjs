// The landing page. Every program and output comes from site/src/captured.json, every benchmark
// number and the shrinking trace from site/src/data.json, and the status text from README.md.

import { esc, highlight, spans, terminal } from './ichor.mjs'
import { faqHtml } from './seo.mjs'
import { DIAL_OPS, SAMPLES } from '../src/samples.mjs'

const DOCS = 'docs/'

const prompt = cmd => `<span class="l cmd">$ ${esc(cmd)}</span>`
const term = (s, label = 'Output') =>
  `<pre class="term" tabindex="0" aria-label="${label}"><code>${prompt(s.command)}${terminal(s.output, DOCS)}</code></pre>`

/** Lines of `code` that are not in `base`, as a Map for highlight(). */
function changed(code, base) {
  const old = new Set(base.split('\n'))
  return new Map(code.split('\n').flatMap((l, i) => l.trim() && !old.has(l) ? [[i + 1, 'new']] : []))
}
const code = (s, base) =>
  `<pre class="ic" tabindex="0" aria-label="${s.file}"><code>${highlight(s.code, { marks: spans(s.output), lines: base ? changed(s.code, base) : new Map() })}</code></pre>`

function choices(name, legend, list, on = 0) {
  return `<fieldset class="pick"><legend>${legend}</legend>${list.map(([id, label], i) =>
    `<label><input type="radio" name="${name}" value="${id}"${i === on ? ' checked' : ''}><span>${label}</span></label>`).join('')}</fieldset>`
}

const section = (id, ground, title, body) =>
  `<section id="${id}" class="${ground}"><h2><span>${title}</span></h2>\n${body}\n</section>\n`

export function landing({ captured, data, status, bench, video, site }) {
  const S = captured.samples
  const css = []
  const stack = (demo, ids, render) => {
    for (const id of ids) css.push(`#${demo}:has([value="${id}"]:checked) [data-s="${id}"]{display:block}`)
    return `<div class="stack">${ids.map(id => `<div class="state" data-s="${id}">${render(id)}</div>`).join('')}</div>`
  }

  // --- opening -------------------------------------------------------------------------------
  const hero = `<section class="yellow hero" id="top">
<div class="lead">
<p class="what">A compiled, memory-safe systems language without a garbage collector or lifetime annotations, where a function’s signature says what can go wrong and what it may touch. Twelve short lessons teach the language.</p>
<p class="ver"><b>${esc(captured.version)}</b> An early release. The language can still change. <a href="#status">What works and what does not</a></p>
</div>
<p class="go"><a class="main" href="${DOCS}learn.html">Learn Ichor</a><a href="${DOCS}about.html">What it is</a><a href="${DOCS}">Docs</a>${site.repo ? `<a href="${esc(site.repo)}">Source</a>` : ''}</p>
<h1><span class="sr">Ichor, a memory-safe systems language</span>${[...'ICHOR'].map((c, i) => `<span aria-hidden="true"><i style="--i:${i}">${c}</i></span>`).join('')}</h1>
</section>
`
  const row = (src, note) => `<div class="part"><dt><code>${highlight(src).replace(/<\/?span[^>]*>/g, '')}</code></dt><dd>${note}</dd></div>`
  const signature = `<section class="ink signature" id="signature" aria-label="Reading a signature">
<dl>
${row('fn publish(', 'A function from a program that compiles.')}
${row('    title: str,', 'Reads the title. The caller keeps it.')}
${row('    own draft: str,', 'Takes the draft. The caller cannot use it afterwards.')}
${row('    inout log: List&lt;str&gt;,'.replace('&lt;', '<').replace('&gt;', '>'), 'May change the log. The call must say <code>&amp;log</code>.')}
${row(') -> u64', 'Returns an owned value. References are never returned or stored.')}
${row('! IoError | Empty', 'Every way it can fail. The caller has to deal with both.')}
${row('uses Fs, Clock', 'Everything it may reach outside the program.')}
</dl>
</section>
`

  const trailer = !video ? '' : `<section class="mustard trailer" id="trailer" aria-label="Trailer">
<div class="screen"><video controls playsinline preload="none"${video.poster ? ` poster="${esc(video.poster)}"` : ''} width="1920" height="1080" aria-label="Ichor trailer"><source src="${esc(video.src)}" type="video/mp4"><a href="${esc(video.src)}">Download the trailer</a></video><button type="button" hidden>Play the trailer</button></div>
<p>The trailer${video.length ? `. ${video.length}, with sound${video.size ? `, ${video.size}` : ''}` : ', with sound'}.</p>
</section>
`

  // --- ownership -----------------------------------------------------------------------------
  const own = [
    ['own_ok', 'Nothing, it compiles'],
    ['own_moved', 'Use the flask after giving it away'],
    ['own_read', 'Change it in a function that only reads'],
    ['own_mark', 'Leave out the <code>&amp;</code>'],
    ['own_field', 'Keep the label of a borrowed flask'],
  ]
  const ownership = section('ownership', 'ochre', 'Ownership', `<div class="demo side" id="own">
<div class="say">
<p>A parameter reads its argument, changes it (<code>inout</code>) or takes it (<code>own</code>). A value has one owner and is destroyed when the owner goes out of scope.</p>
<p>References exist only as parameters. None can be stored in a field or returned, so none can dangle, and there are no lifetimes to write. The cost: some programs need a <code>.clone()</code> or an index where another language would keep a reference. <a href="${DOCS}ownership.html">Ownership, with its trade-offs</a></p>
${choices('own', 'What to break', own, 1)}
</div>
${stack('own', own.map(o => o[0]), id => code(S[id], S.own_ok.code) + term(S[id]))}
</div>`)

  // --- errors --------------------------------------------------------------------------------
  const portLines = highlight(S.err_111.code).match(/<span class="l">.*?<\/span>(?=<span class="l">|$)/g)
  const first = S.err_111.code.split('\n').findIndex(l => l.trim().startsWith('Empty =>'))
  const NAMES = ['Empty', 'BadDigit', 'TooBig']
  const arms = portLines.map((l, i) => {
    const k = i - first
    return k >= 0 && k < 3 ? `<label class="l arm" for="arm${k}">${l.slice(16, -7)}</label>` : l
  }).join('')
  const bits = ['111', '110', '101', '100', '011', '010', '001', '000']
  for (const b of bits) {
    css.push('#err' + [...b].map((x, i) => x === '1' ? `:has(#arm${i}:checked)` : `:not(:has(#arm${i}:checked))`).join('') + ` [data-s="${b}"]{display:block}`)
  }
  for (const i of [0, 1, 2]) css.push(`#err:not(:has(#arm${i}:checked)) .arm[for="arm${i}"]{text-decoration:line-through;background:var(--oxide);color:var(--cream)}#err:not(:has(#arm${i}:checked)) .arm[for="arm${i}"] i{color:inherit}`)
  const errors = section('errors', 'yellow', 'Error sets', `<div class="demo half" id="err">
<div class="say wide">
<p>The part of a signature after <code>!</code> lists the ways a function can fail. <code>?</code> passes a failure up, <code>else</code> supplies a fallback, and <code>catch</code> takes the set apart. A <code>catch</code> that misses a case does not compile. Switch the cases on and off to see. <a href="${DOCS}errors.html">Errors</a></p>
</div>
<pre class="ic" tabindex="0" aria-label="port.ic"><code>${arms}</code></pre>
<div>
<fieldset class="cover"><legend>Which failures have an arm</legend>
${NAMES.map((n, i) => `<label><input type="checkbox" id="arm${i}"${i < 2 ? ' checked' : ''}><span>${n}</span></label>`).join('\n')}
</fieldset>
<div class="stack">${bits.map(b => `<div class="state" data-s="${b}">${term(S['err_' + b])}</div>`).join('')}</div>
</div>
</div>`)

  // --- capabilities --------------------------------------------------------------------------
  const plug = { cap_test: ['MemFs', 'in memory', 1, 'uses Fs', 'cream'], cap_main: ['Fs', 'the real disk', 1, 'uses Fs', 'yellow'],
    cap_nouses: ['Fs', 'the real disk', 0, 'no `uses`', 'yellow'], cap_nowith: ['', '', 1, 'uses Fs', 'cream'] }
  const plugSvg = id => {
    const [name, sub, socket, uses, fill] = plug[id]
    const inPlace = socket && name
    const title = !name ? 'Nothing is plugged into save_score.' : inPlace ? `${name} is plugged into save_score.` : 'Fs cannot be plugged into save_score: it has no socket.'
    return `<svg class="plug" viewBox="0 0 360 300" role="img" aria-label="${title}">
${name ? `<g class="${inPlace ? 'in' : 'out'}"><path class="cord" d="M172 -300h16V${inPlace ? 60 : 22}h-16z"/><path class="${fill}" d="M80 ${inPlace ? 60 : 22}h200v84h-44v44h-28v-44h-56v44h-28v-44H80z"/>
<text x="180" y="${inPlace ? 101 : 63}" class="big">${name}</text><text x="180" y="${inPlace ? 125 : 87}">${sub}</text></g>` : ''}
<path class="body" d="${socket ? 'M10 144h114v44h28v-44h56v44h28v-44h114v146H10z' : 'M10 176h340v114H10z'}"/>
<text x="180" y="${socket ? 235 : 230}" class="big on">save_score</text><text x="180" y="${socket ? 262 : 257}" class="on">${uses.replace(/`/g, '')}</text></svg>`
  }
  const caps = [
    ['cap_test', 'A test, with files in memory'],
    ['cap_main', 'The program, with the real disk'],
    ['cap_nouses', 'Leave out <code>uses Fs</code>'],
    ['cap_nowith', 'Test it without a <code>with</code>'],
  ]
  const capabilities = section('capabilities', 'mustard', 'Capabilities', `<div class="demo side" id="cap">
<div class="say">
<p>Printing, files, the network, the clock, the environment and randomness are interfaces. A function has to name the ones it reaches with <code>uses</code>, and so does everything that calls it, up to <code>main</code> or a <code>with</code>.</p>
<p>A test installs its own version the same way a program installs the real one. You can declare interfaces for your own services too. <a href="${DOCS}capabilities.html">Capabilities</a></p>
${choices('cap', 'What to run', caps)}
</div>
${stack('cap', caps.map(c => c[0]), id => `<div class="with-plug">${code(S[id], id === 'cap_nouses' ? S.cap_main.code : id === 'cap_nowith' ? S.cap_test.code : null)}${plugSvg(id)}</div>${term(S[id])}`)}
</div>`)

  // --- property tests ------------------------------------------------------------------------
  const shrink = data.shrink
  const trace = shrink.trace.map(t => t.slice(1, -1).split(', '))
  const last = trace.length - 1
  const bar = v => `<li style="--w:${barWidth(v)}"><span>${v}</span></li>`
  const slots = Math.max(...trace.map(t => t.length))
  const props = section('properties', 'yellow', 'Property tests', `<div class="demo side" id="prop">
<div class="say">
<p>A <code>prop</code> states something that should hold for every input. The runner makes up ${shrink.cases} inputs. When one fails, it looks for a smaller one that fails too, and prints a seed that replays the run. <a href="${DOCS}testing.html">Testing</a></p>
<p><code>largest</code> starts from zero, which is wrong for a list of negative numbers. The runner found one on input ${shrink.failed_at_case}.</p>
${choices('prop', 'The first line of <code>largest</code>', [['prop_bug', '<code>best: i64 = 0</code>'], ['prop_fixed', '<code>best = xs[0]</code>']])}
</div>
${stack('prop', ['prop_bug', 'prop_fixed'], id => code(S[id], id === 'prop_fixed' ? S.prop_bug.code : null) + term(S[id]) + (id === 'prop_bug' ? `
<div class="shrink" data-trace='${JSON.stringify(trace)}' style="--slots:${slots}">
<h3>The ${last} steps between the first failure and the report</h3>
<div class="run"><button type="button" hidden>Replay</button><label for="step">Step <output for="step">0</output> of ${last}</label>
<input id="step" type="range" min="0" max="${last}" value="0"></div>
<ol aria-label="The list at this step">${trace[0].map(bar).join('')}</ol>
<p>Bar length follows the number of digits. Recorded from the runner at seed 146.</p>
</div>` : ''))}
</div>`)

  // --- tasks ---------------------------------------------------------------------------------
  const T = 90
  const lanes = {
    task_gather: [[['north', 90, 'done'], ['east', 40, 'done'], ['west', 60, 'done']], 90, 'all three results'],
    task_first: [[['north', 40, 'cancelled'], ['east', 40, 'done, wins'], ['west', 40, 'cancelled']], 40, 'east’s result'],
    task_fail: [[['north', 40, 'cancelled'], ['south', 40, 'raises Down'], ['west', 40, 'cancelled']], 40, 'the failure'],
  }
  const lane = id => {
    if (!lanes[id]) return ''
    const [rows, end, result] = lanes[id]
    return `<div class="lanes" role="img" aria-label="${rows.map(r => `${r[0]}: ${r[2]} at ${r[1]} ms`).join('; ')}. The block ends at ${end} ms with ${result}.">
${rows.map(([n, ms, what]) => `<div class="lane ${what.split(/[ ,]/)[0]}"><b>${n}</b><span style="--w:${ms / T}"><em>${what}</em></span></div>`).join('')}
<div class="end" style="--w:${end / T}"><span>${end} ms: ${result}</span></div></div>
<p class="note">Drawn from the sleeps in the code, not measured.</p>`
  }
  const tasks = [
    ['task_gather', '<code>gather</code>: wait for all'],
    ['task_first', '<code>first</code>: keep the fastest'],
    ['task_fail', 'One of them fails'],
    ['task_mutate', 'Count in a shared variable'],
  ]
  const tasksHtml = section('tasks', 'ochre', 'Tasks', `<div class="demo side" id="task">
<div class="say">
<p>Tasks run only inside a <code>group</code>, <code>gather</code> or <code>first</code> block, and the block waits for every task it started. That is why a task may borrow the variables around it.</p>
<p>Tasks are operating system threads. Cancelling is cooperative: a sleep or a channel operation returns early, and long computations check <code>cancelled()</code>. <a href="${DOCS}concurrency.html">Concurrency</a></p>
${choices('task', 'What to run', tasks)}
</div>
${stack('task', tasks.map(t => t[0]), id => code(S[id]) + term(S[id]) + lane(id))}
</div>`)

  // --- arithmetic ----------------------------------------------------------------------------
  const START = 250
  const panicText = captured.dial.plus.find(r => r[0])[1]
  const dialData = Object.fromEntries(DIAL_OPS.map(o => [o.id, captured.dial[o.id].map(r => r[0] ? null : +r[1])]))
  const dial = section('arithmetic', 'yellow', 'Arithmetic', `<div class="demo" id="dial">
<div class="say wide">
<p>Integer overflow stops the program, in every build mode. If you want wrapping or clamping, there is an operator or a function that says so. Lossy conversions are written out in the same way. <a href="${DOCS}tour.html#numbers">Numbers</a></p>
</div>
<div class="knob"><label for="level"><code>let level: u8 = <output for="level">${START}</output></code></label>
<input id="level" type="range" min="0" max="255" value="${START}"></div>
<div class="results" data-panic="${esc(panicText)}">
${DIAL_OPS.map(o => {
    const v = dialData[o.id][START]
    return `<div data-op="${o.id}"${v === null ? ' class="panic"' : ''}><h3><code>${esc(o.label)}</code></h3><output>${v ?? 'panic'}</output><p>${v === null ? 'integer overflow, exit status 70' : 'exit status 0'}</p></div>`
  }).join('\n')}
</div>
<script type="application/json" id="dial-data">${JSON.stringify(dialData)}</script>
<p class="note">Each program was run once for every value of <code>level</code> from 0 to 255; these are the recorded results.</p>
</div>`)

  // --- C -------------------------------------------------------------------------------------
  const cOut = section('c', 'mustard', 'Compiled to C', `<div class="demo">
<div class="say wide"><p>The compiler writes C11 and hands it to gcc, which builds a native executable. <code>ichor emit-c</code> prints what it wrote. Below is one function and the C for it, unedited. <code>ic_add_u32</code> is the checked addition.</p></div>
<div class="pair"><figure><figcaption>total.ic</figcaption>${code(S.c_out)}</figure>
<figure><figcaption>from <code>${esc(S.c_out.command)}</code></figcaption><pre class="plain" tabindex="0"><code>${S.c_out.output.replace(/\n$/, '').split('\n').map(l => `<span class="l">${esc(l)}</span>`).join('')}</code></pre></figure></div>
</div>`)

  // --- speed ---------------------------------------------------------------------------------
  const B = data.benchmarks
  const rows = Object.entries(B.results).map(([name, r]) => ({ name, ...r }))
  const langs = [...B.languages].filter(l => l.times_ichor).sort((a, b) => a.times_ichor - b.times_ichor)
  // The bars are to scale for the compiled languages; the interpreted ones are given in words.
  const near = langs.filter(l => l.times_ichor < 5), far = langs.filter(l => l.times_ichor >= 5)
  const top = Math.max(...near.map(l => l.times_ichor))
  const secs = ms => ms >= 9995 ? (ms / 1000).toFixed(0) + ' s' : ms >= 999.5 ? (ms / 1000).toFixed(1) + ' s' : ms.toFixed(0) + ' ms'
  const cells = all => {
    const best = Math.min(...langs.map(l => all[l.id]))
    return langs.map(l => `<td class="${[l.id === 'ichor' && 'us', all[l.id] === best && 'best'].filter(Boolean).join(' ')}">${secs(all[l.id])}</td>`).join('')
  }
  const speed = section('speed', 'yellow', 'Speed', `<div class="say wide"><p>${speedText(rows, langs)}</p></div>
<table class="bench langs">
<caption>Average run time of ${WORDS[rows.length]} programs, with Ichor as 1. Shorter is faster.</caption>
<thead class="sr"><tr><th scope="col">Language</th><th scope="col">Times as long as Ichor</th></tr></thead>
<tbody>
${near.map(l => `<tr class="${l.id === 'ichor' ? 'us' : ''}"><th scope="row">${esc(l.name)}</th><td><span class="bar" style="--w:${(l.times_ichor / top).toFixed(4)}"><span>${l.times_ichor.toFixed(2)}</span></span></td></tr>`).join('\n')}
</tbody></table>
<p class="far">${far.map(l => `${esc(l.name)} takes ${l.times_ichor.toFixed(0)} times as long`).join(', ')}.</p>
<div class="scroll" tabindex="0" role="region" aria-label="Times by program and language"><table class="ms">
<caption>The times behind it: the best run of each program. The fastest in each row is underlined.</caption>
<thead><tr><th scope="col">Program</th>${langs.map(l => `<th scope="col">${esc(l.name)}</th>`).join('')}</tr></thead>
<tbody>${rows.map(r => `<tr><th scope="row">${esc(r.name)}</th>${cells(r.all_ms)}</tr>`).join('')}${B.stations ? `<tr class="apart"><th scope="row">stations, ${(B.stations.rows / 1e6).toFixed(0)} million lines</th>${cells(B.stations.all_ms)}</tr>` : ''}</tbody></table></div>
<div class="cols">${bench}</div>`)

  // --- run, status, origins ------------------------------------------------------------------
  const run = section('run', 'ink', 'Run it', `<div class="steps">
<div><h3>You need</h3><p>Node 26 or newer and gcc (tested with gcc 13). There is nothing to install: the compiler has no runtime dependencies and runs from a checkout.</p>
${site.repo ? `<pre class="sh" tabindex="0"><code><span class="l">git clone ${esc(site.repo)}</span></code></pre>` : ''}</div>
<div><h3>Save this as hello.ic</h3>${code(S.hello)}</div>
<div><h3>In the root of the checkout</h3>${term({ ...S.hello, command: 'bin/' + S.hello.command })}
<p>To call it as <code>ichor</code> from anywhere, add the checkout’s <code>bin/</code> directory to your <code>PATH</code>.</p></div>
</div>
<div class="tools"><h3>Commands</h3><dl>
<dt><code>ichor run FILE</code></dt><dd>compile and run a program</dd>
<dt><code>ichor build FILE</code></dt><dd>produce an executable</dd>
<dt><code>ichor check FILE</code></dt><dd>type and ownership checks only</dd>
<dt><code>ichor test FILE</code></dt><dd>run <code>test</code> and <code>prop</code> items</dd>
<dt><code>ichor emit-c FILE</code></dt><dd>print the generated C</dd>
</dl><p>Then read the <a href="${DOCS}tour.html">tour</a>, or one of the <a href="examples/">example programs</a>.</p></div>`)

  const statusHtml = section('status', 'yellow', 'Status', `<div class="cols">${status}</div>`)

  const questions = section('questions', 'mustard', 'Questions', faqHtml())

  const from = [
    ['Koka', 'https://koka-lang.github.io/', 'capability passing'],
    ['Effekt', 'https://effekt-lang.org/', 'capability passing'],
    ['Hylo', 'https://www.hylo-lang.org/', 'mutable value semantics'],
    ['Zig', 'https://ziglang.org/', 'error sets and test blocks'],
    ['Trio', 'https://trio.readthedocs.io/', 'structured concurrency'],
  ]
  const origins = section('origins', 'ochre', `Inspired by <a href="${site.blood}">Blood</a>`, `<div class="split">
<div class="say"><p>Ichor began as a response to the <a href="${site.blood}">Blood language</a>. Blood’s testable services and built-in property tests were the spark. The goal of Ichor is to offer those same strengths on a memory model that is sound by construction.</p>
<p>Ichor is original work. It shares no code, text or examples with Blood or with the languages listed here.</p></div>
<table class="from"><caption>It also draws on</caption><tbody>${from.map(([n, u, w]) => `<tr><th scope="row"><a href="${u}">${n}</a></th><td>${w}</td></tr>`).join('')}</tbody></table>
</div>`)

  return { css: css.join('\n') + '\n', body: hero + signature + trailer + ownership + errors + capabilities + props + tasksHtml + dial + cOut + speed + run + statusHtml + questions + origins +
    '<div class="sr" role="status" id="say"></div><noscript><style>.run,.knob input{display:none}</style></noscript>' }
}

// Kept in step with barWidth() in site/src/site.js.
function barWidth(v) { return (v.replace('-', '').length / 19).toFixed(3) }

const WORDS = ['none', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
function speedText(rows, langs) {
  const by = Object.fromEntries(langs.map(l => [l.id, l.times_ichor]))
  const wins = id => rows.filter(r => r.all_ms.ichor * 1.02 < r.all_ms[id]).length
  const vs = (id, name) => Math.abs(by[id] - 1) < .03 ? `${name} is level with it` : by[id] > 1
    ? `${name} takes ${Math.round((by[id] - 1) * 100)} percent longer than Ichor` : `${name} takes ${Math.round((1 - by[id]) * 100)} percent less time than Ichor`
  return `Averaged over ${WORDS[rows.length]} small programs, ${vs('rust', 'Rust')} and ${vs('c', 'C')}. Ichor beats Rust by more than 2 percent on ${WORDS[wins('rust')]} of them, and C on ${WORDS[wins('c')]}. Its bounds and overflow checks are on in every run.`
}
