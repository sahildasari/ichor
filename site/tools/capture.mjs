// Runs every program of site/src/samples.mjs with bin/ichor and records the real output in
// site/src/captured.json. Run it after changing a sample or the compiler:
//
//   node site/tools/capture.mjs

import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DIAL_OPS, SAMPLES, source } from '../src/samples.mjs'

const SITE = join(dirname(fileURLToPath(import.meta.url)), '..')
const ICHOR = join(SITE, '..', 'bin', 'ichor')

function run(cmd, args, cwd) {
  // one file for both streams, so the lines keep the order a terminal would show
  const log = join(cwd, 'captured.log')
  const fd = openSync(log, 'w')
  const r = spawnSync(cmd, args, { cwd, stdio: ['ignore', fd, fd] })
  closeSync(fd)
  return { exit: r.status, output: readFileSync(log, 'utf8').replaceAll(cwd + '/', '') }
}

/** The definition of one function out of the generated C, unchanged. */
function cFunction(c, name) {
  const m = c.match(new RegExp(`^[^\\n;]*\\b\\w*__${name}\\([^;\\n]*\\{\\n[\\s\\S]*?^\\}\\n`, 'm'))
  if (!m) throw new Error(`no C function for ${name}`)
  return m[0]
}

const out = { version: execFileSync(ICHOR, ['--version'], { encoding: 'utf8' }).trim().replace('ichor ', ''), samples: {}, dial: {} }
let failed = false

for (const [name, s] of Object.entries(SAMPLES)) {
  const dir = mkdtempSync(join(tmpdir(), 'ichor-site-'))
  const code = source(s)
  writeFileSync(join(dir, s.file), code)
  const extra = s.args ? s.args.split(' ') : []
  const r = run(ICHOR, [s.cmd, s.file, ...extra], dir)
  rmSync(dir, { recursive: true })
  if (r.exit !== s.exit) {
    failed = true
    console.error(`${name}: exit status ${r.exit}, expected ${s.exit}\n${r.output}`)
    continue
  }
  if (s.cmd === 'emit-c') r.output = cFunction(r.output, s.function)
  out.samples[name] = { file: s.file, command: ['ichor', s.cmd, s.file, ...extra].join(' '), exit: r.exit, code, output: r.output }
  console.log(`${name}: ${r.output.split('\n').length - 1} lines`)
}

// The u8 dial: one build per operator, then a real run for each of the 256 inputs.
for (const op of DIAL_OPS) {
  const dir = mkdtempSync(join(tmpdir(), 'ichor-site-'))
  writeFileSync(join(dir, 'level.ic'), op.code)
  const built = run(ICHOR, ['build', 'level.ic', '-o', 'level'], dir)
  if (built.exit !== 0) { console.error(built.output); process.exit(1) }
  out.dial[op.id] = Array.from({ length: 256 }, (_, n) => {
    const r = run(join(dir, 'level'), [String(n)], dir)
    if (r.exit !== 0 && r.exit !== 70) throw new Error(`level ${n}: exit status ${r.exit}`)
    return [r.exit, r.output.trimEnd()]
  })
  rmSync(dir, { recursive: true })
  console.log(`dial ${op.id}: 256 runs, ${out.dial[op.id].filter(r => r[0]).length} panics`)
}

if (failed) process.exit(1)
writeFileSync(join(SITE, 'src', 'captured.json'), JSON.stringify(out, null, 1) + '\n')
