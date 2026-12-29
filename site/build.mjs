// Builds the website into site/dist/. No dependencies:
//
//   node site/build.mjs
//
// Pages: the landing page, docs/ (from docs/*.md and SPEC.md) and examples/ (from examples/).
// Every link inside the site is relative, so it can be served from any path. The build fails on
// a broken internal link.

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { esc, highlight } from './lib/ichor.mjs'
import { landing } from './lib/landing.mjs'
import { render } from './lib/markdown.mjs'
import { exercises, mistakes, playPage, writeChecker } from './lib/play.mjs'
import { markSvg, shell } from './lib/shell.mjs'

const SITE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(SITE, '..')
const DIST = join(SITE, 'dist')
const read = (...p) => readFileSync(join(ROOT, ...p), 'utf8')
const pages = new Map()
const put = (path, text) => {
  mkdirSync(dirname(join(DIST, path)), { recursive: true })
  writeFileSync(join(DIST, path), text)
  if (path.endsWith('.html')) pages.set(path, text)
}

const config = JSON.parse(read('site/config.json'))
const data = JSON.parse(read('site/src/data.json'))
const captured = JSON.parse(read('site/src/captured.json'))
const version = JSON.parse(read('package.json')).version
const site = { ...config, repo: config.repo.replace(/\/$/, ''), version }
if (captured.version !== version) console.warn(`warning: site/src/captured.json is from ${captured.version}, the compiler is ${version}: run node site/tools/capture.mjs`)
const repoFile = path => site.repo ? `${site.repo}/blob/main/${path}` : null

rmSync(DIST, { recursive: true, force: true })
mkdirSync(join(DIST, 'media'), { recursive: true })
mkdirSync(join(DIST, 'assets'))

// --- video ---------------------------------------------------------------------------------

// `video` in config.json is a file of this repository, an address, or empty for no trailer.
const hosted = /^https:/.test(config.video)
const mp4 = join(ROOT, config.video)
const video = !config.video ? null : hosted ? { src: config.video, poster: 'media/poster.png', length: config.videoLength } : { file: basename(mp4), poster: 'poster.jpg', length: duration(readFileSync(mp4)), size: `${(statSync(mp4).size / 1e6).toFixed(1)} MB` }
if (video && hosted) copyFileSync(join(ROOT, config.poster), join(DIST, 'media', 'poster.png'))
if (video && !hosted) {
video.src = 'media/' + video.file
copyFileSync(mp4, join(DIST, 'media', video.file))
const still = spawnSync('ffmpeg', ['-v', 'error', '-ss', String(config.posterAt), '-i', mp4, '-frames:v', '1', '-q:v', '3', join(DIST, 'media', video.poster)])
if (still.status !== 0) {
  console.warn('note: no ffmpeg, so the poster is ' + config.poster)
  video.poster = 'poster.png'
  copyFileSync(join(ROOT, config.poster), join(DIST, 'media', video.poster))
}
video.poster = 'media/' + video.poster
}

/** Length of an MP4 from its movie header, as "1 min 19 s". */
function duration(b) {
  const at = b.indexOf('mvhd') + 4
  const long = b[at] === 1
  const s = long ? Number(b.readBigUInt64BE(at + 24)) / b.readUInt32BE(at + 20) : b.readUInt32BE(at + 16) / b.readUInt32BE(at + 12)
  return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`
}

// --- landing page ----------------------------------------------------------------------------

const readme = read('README.md')
const block = (name, text) => {
  const m = text.match(new RegExp(`<!-- ${name}:BEGIN -->\\n([\\s\\S]*?)<!-- ${name}:END -->`))
  if (!m) throw new Error(`there is no ${name} block in the README`)
  return m[1]
}
const fromReadme = (md, folder = '') => render(md, { link: h => /^(https?:|#)/.test(h) ? h : h === 'examples/' ? 'examples/' : /^docs\/.*\.md$/.test(h) ? h.replace('.md', '.html') : repoFile(posix.join(folder, h)) }).html
// The tables are generated from site/src/data.json; the paragraphs of bench/README.md
// that explain them are used as they are.
const benchText = block('BENCH', read('bench/README.md')).split(/\n\n+/).filter(p => /^(Array bounds|The largest|Reading 100|Measured on)/.test(p)).join('\n\n')

const home = landing({ captured, data, status: fromReadme(block('STATUS', readme)), bench: fromReadme(benchText, 'bench'), video, site })
put('index.html', shell({
  title: 'Ichor, a memory-safe systems language', page: 'landing', root: '', site, script: true, body: home.body,
  description: 'Ichor is a compiled, memory-safe systems language without a garbage collector or lifetime annotations. A function’s signature says what can go wrong and what it may touch.',
}))

// --- documentation -----------------------------------------------------------------------------

const DOCS = [
  ['about', 'What Ichor is', 'Learn'], ['getting-started', 'Getting started'], ['learn', 'Course'], ['tour', 'Tour'], ['recipes', 'Recipes'],
  ['ownership', 'Ownership', 'Topics'], ['errors', 'Errors'], ['capabilities', 'Capabilities'], ['testing', 'Testing'],
  ['concurrency', 'Concurrency'], ['packages', 'Packages'], ['performance', 'Performance'],
  ['stdlib', 'Standard library', 'Reference'], ['cli', 'Command line'], ['diagnostics', 'Diagnostics'], ['spec', 'Specification'],
]
for (const f of readdirSync(join(ROOT, 'docs'))) {
  if (f.endsWith('.md') && f !== 'README.md' && !DOCS.some(d => d[0] + '.md' === f)) throw new Error(`docs/${f} is not listed in site/build.mjs`)
}
const docLink = href => {
  if (/^(https?:|#)/.test(href)) return href
  const [path, hash] = href.split('#')
  const to = path === '../SPEC.md' ? 'spec.html' : path === '../examples/' ? '../examples/' : path === '../README.md' ? '../'
    : /^[\w-]+\.md$/.test(path) ? path.replace('README.md', './').replace('.md', '.html') : repoFile(posix.join('docs', path))
  const id = path === '../README.md' ? { usage: 'run', benchmarks: 'speed' }[hash] ?? hash : hash
  return to && to + (id ? '#' + id : '')
}

function docPage({ out, name, title, heading = title, html, toc = [], prev, next, page, list, description }) {
  const items = list.map(([id, label, group]) => {
    const here = id === name
    const inner = here && toc.length ? `<ol>${toc.filter(t => t.level === 2).map(t => `<li><a href="#${t.id}">${t.text}</a></li>`).join('')}</ol>` : ''
    return `${group ? `<li class="group">${group}</li>` : ''}<li><a href="${id === 'index' ? './' : id + '.html'}"${here ? ' aria-current="page"' : ''}>${label}</a>${inner}</li>`
  }).join('')
  const step = (p, word) => p ? `<a href="${p[0]}.html"><small>${word}</small>${p[1]}</a>` : '<span></span>'
  put(out, shell({
    title: `${title}, Ichor`, description, root: '../', page, site, script: page === 'docs' ? ['search-index.js', 'docs.js'] : false,
    body: `<div class="book"><nav class="side" aria-label="${page === 'docs' ? 'Documentation' : 'Examples'}">${page === 'docs' ? SEARCH : ''}<ul>${items}</ul></nav>
<article><h1>${heading}</h1><div class="text">${html}</div>
<nav class="turn" aria-label="Previous and next">${step(prev, 'Previous')}${step(next, 'Next')}</nav></article></div>`,
  }))
}

const SEARCH = '<div class="search" hidden><label for="q">Search the docs</label><input id="q" type="search" autocomplete="off" spellcheck="false"><ol id="hits" hidden></ol><p class="sr" role="status" id="found"></p></div>'
const plain = h => h.replace(/<pre[\s\S]*?<\/pre>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
const entries = [] // [page, heading, address, text]: one for each section of the documentation

DOCS.forEach(([name, label], i) => {
  const r = render(name === 'spec' ? read('SPEC.md') : read('docs', name + '.md'), { link: docLink })
  for (const part of r.html.split(/(?=<h[23] )/)) {
    const h = part.match(/^<h[23] id="([^"]+)"[^>]*>([\s\S]*?)<\/h[23]>/)
    const body = plain(h ? part.slice(h[0].length) : part)
    if (h || body) entries.push([label, h ? plain(h[2]) : label, `${name}.html${h ? '#' + h[1] : ''}`, body.slice(0, 3000)])
  }
  docPage({ out: `docs/${name}.html`, name, title: label, heading: esc(r.title), html: r.html, toc: r.toc, prev: DOCS[i - 1], next: DOCS[i + 1], page: 'docs', list: DOCS,
    description: `${label}: documentation of the Ichor programming language.` })
})
const index = render(read('docs/README.md'), { link: docLink })
docPage({ out: 'docs/index.html', name: 'index', title: 'Documentation', html: index.html, page: 'docs', list: DOCS, next: DOCS[0], description: 'Documentation of the Ichor programming language.' })

// --- examples ------------------------------------------------------------------------------------

const table = [...read('examples/README.md').matchAll(/^\| \[([\w./]+)\]\([\w./]+\) \| (.*) \|$/gm)]
const EXAMPLES = table.map(m => ({ name: m[1].replace(/\.ic$|\/$/, ''), label: m[1], subject: m[2] }))
if (!EXAMPLES.length) throw new Error('examples/README.md has no table of examples')
const exList = EXAMPLES.map(e => [e.name, e.label])
const hasOutput = e => existsSync(join(ROOT, 'examples/expected', e.name + '.out'))
EXAMPLES.forEach((e, i) => {
  const files = e.label.endsWith('/')
    ? readdirSync(join(ROOT, 'examples', e.name)).filter(f => f.endsWith('.ic')).sort((a, b) => (b === 'main.ic') - (a === 'main.ic')).map(f => `${e.name}/${f}`)
    : [e.label]
  const main = files[0]
  const runs = hasOutput(e) // otherwise its output varies, and that of its tests is shown
  const out = read('examples/expected', e.name + (runs ? '.out' : '.test.out'))
  const html = `<p>${esc(e.subject[0].toUpperCase() + e.subject.slice(1))}.</p>` +
    files.map(f => `<h2 id="${basename(f, '.ic')}">${esc(f)}</h2><pre class="ic" tabindex="0"><code>${highlight(read('examples', f))}</code></pre>`).join('') +
    `<h2 id="output">Output</h2><pre class="term" tabindex="0"><code><span class="l cmd">$ bin/ichor ${runs ? 'run' : 'test'} examples/${esc(main)}</span>${out.replace(/\n$/, '').split('\n').map(l => `<span class="l">${esc(l) || ' '}</span>`).join('')}</code></pre>`
  docPage({ out: `examples/${e.name}.html`, name: e.name, title: e.label, html, prev: exList[i - 1], next: exList[i + 1], page: 'examples', list: exList,
    description: `${e.label}, an example program in Ichor: ${e.subject}.` })
})
docPage({ out: 'examples/index.html', name: 'index', title: 'Examples', page: 'examples', list: exList, next: exList[0], description: 'Example programs in Ichor, with their output.',
  html: `<p>Longer programs, each with the output it prints or that of its tests.</p><div class="table"><table><thead><tr><th>Program</th><th>Subject</th></tr></thead><tbody>${EXAMPLES.map(e =>
    `<tr><td><a href="${e.name}.html"><code>${e.label}</code></a></td><td>${esc(e.subject)}</td></tr>`).join('')}</tbody></table></div>` })

// --- the compiler in the browser --------------------------------------------------------------------

const diagnostics = render(read('docs/diagnostics.md'), { link: h => /^(https?:|#)/.test(h) ? h.replace(/^#/, '../docs/diagnostics.html#') : '../docs/' + docLink(h) }).html
const reasons = Object.fromEntries(diagnostics.split(/(?=<h[23] )/).flatMap(part => {
  const h = part.match(/^<h3 [^>]*>(?:<[^>]+>)*([EW]\d{4})[\s\S]*?<\/h3>/)
  return h ? [[h[1], part.slice(h[0].length).replace(/ tabindex="0"/g, '')]] : []
}))
if (Object.keys(reasons).length !== read('docs/diagnostics.md').match(/^### [EW]\d{4}/gm).length) throw new Error('the page of diagnostics has headings that site/build.mjs does not recognise')
const groups = [
  ['Examples', EXAMPLES.filter(e => e.label.endsWith('.ic')).map(e => ({ id: e.name, label: e.label, text: read('examples', e.label) }))],
  ['Exercises of the course', exercises()],
  ['Mistakes to fix', mistakes(read('docs/diagnostics.md'))],
]
put('play/index.html', shell({
  title: 'Try Ichor', page: 'play', root: '../', site, script: ['play.js'], body: playPage({ groups, reasons, modules: writeChecker(join(DIST, 'play')) }),
  description: 'Write and run Ichor programs in the browser, without installing anything.',
}))

// --- assets ----------------------------------------------------------------------------------------

writeFileSync(join(DIST, 'assets/style.css'), read('site/src/style.css') + '\n/* generated by site/build.mjs: which recorded state is visible */\n' + home.css)
for (const f of ['site.js', 'docs.js']) copyFileSync(join(SITE, 'src', f), join(DIST, 'assets', f))
writeFileSync(join(DIST, 'assets/search-index.js'), 'const INDEX = ' + JSON.stringify(entries) + '\n')
for (const f of readdirSync(join(SITE, 'src/fonts')).filter(f => f !== 'README.md')) copyFileSync(join(SITE, 'src/fonts', f), join(DIST, 'assets', f))
writeFileSync(join(DIST, 'assets/mark.svg'), markSvg('#1d1404', '#ffcb05') + '\n')
writeFileSync(join(DIST, '.nojekyll'), '')

// --- link check -------------------------------------------------------------------------------------

const problems = []
for (const [path, html] of pages) {
  for (const [, href] of html.matchAll(/(?:href|src|poster)="([^"]*)"/g)) {
    if (/^(https?|data):/.test(href)) continue
    const [file, hash] = href.split('#')
    let to = file ? posix.join(posix.dirname(path), file) : path
    if (to === '.' || to.endsWith('/')) to = posix.join(to, 'index.html')
    if (!existsSync(join(DIST, to))) problems.push(`${path}: ${href} does not exist`)
    else if (hash && !pages.get(to)?.includes(`id="${hash}"`)) problems.push(`${path}: ${href} has no such heading`)
  }
  const own = hosted ? html.replaceAll(`src="${config.video}"`, '') : html
  if (/<(script|link|img|source|video|iframe)[^>]+(src|href)="https?:/.test(own)) problems.push(`${path}: loads something from another host`)
}
if (problems.length) { console.error(problems.join('\n')); process.exit(1) }
console.log(`${pages.size} pages in site/dist/`)
