// Serves site/dist/ on this machine only, for checking a build:
//
//   node site/serve.mjs [--port 4173] [--base /ichor/]
//
// --base serves the site below a path, as GitHub Pages does for a project.

import { createReadStream, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIST = join(dirname(fileURLToPath(import.meta.url)), 'dist')
const arg = (name, or) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : or
const port = +arg('--port', 4173)
const base = `/${arg('--base', '/').replace(/^\/|\/$/g, '')}/`.replace('//', '/')
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.mp4': 'video/mp4', '.jpg': 'image/jpeg', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8' }

createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
  const fail = code => { res.writeHead(code, { 'content-type': 'text/plain' }); res.end(String(code)) }
  if (!path.startsWith(base)) return fail(404)
  let file = join(DIST, normalize('/' + path.slice(base.length)))
  let stat
  try {
    stat = statSync(file)
    if (stat.isDirectory()) {
      if (!path.endsWith('/')) { res.writeHead(301, { location: path + '/' }); return res.end() }
      file = join(file, 'index.html')
      stat = statSync(file)
    }
  } catch { return fail(404) }
  const head = { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'no-store' }
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  let start = 0, end = stat.size - 1
  if (m && (m[1] || m[2])) {                  // seeking in the video needs ranges
    if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(end, +m[2]) } else start = Math.max(0, stat.size - +m[2])
    if (start > end) return fail(416)
    head['content-range'] = `bytes ${start}-${end}/${stat.size}`
  }
  res.writeHead(m ? 206 : 200, { ...head, 'content-length': end - start + 1 })
  if (req.method === 'HEAD') return res.end()
  createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res)
}).listen(port, '127.0.0.1', () => console.log(`http://localhost:${port}${base}`))
