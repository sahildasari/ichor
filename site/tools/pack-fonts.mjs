// Makes site/src/fonts/*.woff2 from the OpenType files of Inter and JetBrains Mono installed on
// this machine. Run it only when the fonts or the character set change; the results are committed.
//
//   node site/tools/pack-fonts.mjs
//
// It keeps glyph numbering, empties the glyphs the site never shows, writes a small cmap, drops
// GSUB (so no ligatures: `->` stays two characters) and wraps the tables as WOFF2 using the
// Brotli encoder that ships with Node.

import { readFileSync, writeFileSync } from 'node:fs'
import { brotliCompressSync, constants } from 'node:zlib'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'fonts')
const INTER = '/usr/share/fonts/opentype/inter/'
const JB = '/usr/share/fonts/truetype/jetbrains-mono/'

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i)
const chars = s => [...s].map(c => c.codePointAt(0))
const CHARS = [...range(0x20, 0x7e), ...range(0xa0, 0xff), ...chars('–—‘’“”•…‹›−×÷≤≥≠→←↑↓└├│─┌┐')]

const JOBS = [
  [INTER + 'InterDisplay-Black.otf', 'inter-display-black', false],
  [INTER + 'Inter-Medium.otf', 'inter-medium', false],
  [INTER + 'Inter-Bold.otf', 'inter-bold', false],
  [JB + 'JetBrainsMono-Regular.ttf', 'jetbrains-mono-regular', true],
  [JB + 'JetBrainsMono-Bold.ttf', 'jetbrains-mono-bold', true],
]

const TAGS = ('cmap head hhea hmtx maxp name OS/2 post cvt  fpgm glyf loca prep CFF  VORG EBDT EBLC ' +
  'gasp hdmx kern LTSH PCLT VDMX vhea vmtx BASE GDEF GPOS GSUB').match(/.{4} ?/g).map(s => s.slice(0, 4))

function tables(font) {
  const out = {}
  for (let i = 0; i < font.readUInt16BE(4); i++) {
    const at = 12 + 16 * i
    const start = font.readUInt32BE(at + 8)
    out[font.toString('latin1', at, at + 4)] = Buffer.from(font.subarray(start, start + font.readUInt32BE(at + 12)))
  }
  return out
}

/** Reads the (3,10) format 12 or (3,1) format 4 subtable: code point -> glyph. */
function readCmap(b) {
  let best = 0
  for (let i = 0; i < b.readUInt16BE(2); i++) {
    const enc = b.readUInt16BE(4 + 8 * i + 2)
    if (b.readUInt16BE(4 + 8 * i) === 3 && (enc === 1 || enc === 10) && !best) best = b.readUInt32BE(4 + 8 * i + 4)
  }
  const map = new Map()
  if (b.readUInt16BE(best) !== 4) throw new Error('expected a format 4 cmap')
  const n = b.readUInt16BE(best + 6) / 2
  const [end, start, delta, off] = [14, 16 + 2 * n, 16 + 4 * n, 16 + 6 * n].map(o => best + o)
  for (let s = 0; s < n; s++) {
    for (let c = b.readUInt16BE(start + 2 * s); c <= b.readUInt16BE(end + 2 * s) && c !== 0xffff; c++) {
      const r = b.readUInt16BE(off + 2 * s)
      let g = c
      if (r) g = b.readUInt16BE(off + 2 * s + r + 2 * (c - b.readUInt16BE(start + 2 * s)))
      if (r && !g) continue
      map.set(c, (g + b.readUInt16BE(delta + 2 * s)) & 0xffff)
    }
  }
  return map
}

function writeCmap(pairs) {
  const segs = pairs.map(([c, g]) => [c, (g - c) & 0xffff])
  segs.push([0xffff, 1])
  const n = segs.length
  const pow = 2 ** Math.floor(Math.log2(n))
  const b = Buffer.alloc(12 + 16 + 8 * n)
  b.writeUInt16BE(1, 2); b.writeUInt16BE(3, 4); b.writeUInt16BE(1, 6); b.writeUInt32BE(12, 8)
  const head = [4, 16 + 8 * n, 0, 2 * n, 2 * pow, Math.log2(pow), 2 * n - 2 * pow]
  head.forEach((v, i) => b.writeUInt16BE(v, 12 + 2 * i))
  segs.forEach(([c, d], i) => {
    b.writeUInt16BE(c, 26 + 2 * i)
    b.writeUInt16BE(c, 28 + 2 * n + 2 * i)
    b.writeUInt16BE(d, 28 + 4 * n + 2 * i)
  })
  return b
}

function trimGlyf(t, keep) {
  const long = t.head.readInt16BE(50) === 1
  const count = t.maxp.readUInt16BE(4)
  const at = i => long ? t.loca.readUInt32BE(4 * i) : 2 * t.loca.readUInt16BE(2 * i)
  const todo = [...keep]
  while (todo.length) {                        // composites need their parts
    const o = at(todo[0]), g = todo.shift()
    if (at(g + 1) === o || t.glyf.readInt16BE(o) >= 0) continue
    for (let p = o + 10, flags = 0x20; flags & 0x20;) {
      flags = t.glyf.readUInt16BE(p)
      const part = t.glyf.readUInt16BE(p + 2)
      if (!keep.has(part)) { keep.add(part); todo.push(part) }
      p += 4 + (flags & 1 ? 4 : 2) + (flags & 8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0)
    }
  }
  const parts = [], loca = Buffer.alloc(4 * (count + 1))
  let pos = 0
  for (let i = 0; i < count; i++) {
    loca.writeUInt32BE(pos, 4 * i)
    if (!keep.has(i)) continue
    const g = t.glyf.subarray(at(i), at(i + 1))
    const pad = Buffer.alloc((4 - g.length % 4) % 4)
    parts.push(g, pad); pos += g.length + pad.length
  }
  loca.writeUInt32BE(pos, 4 * count)
  t.glyf = Buffer.concat(parts); t.loca = loca; t.head.writeInt16BE(1, 50)
}

/** Rewrites the CharStrings INDEX in place, so no offset in the font changes; the tail is zeros. */
function trimCff(b, keep) {
  const index = at => {
    const n = b.readUInt16BE(at)
    if (!n) return { n, end: at + 2 }
    const size = b[at + 2], base = at + 2 + size * (n + 1)
    const off = i => base + b.readUIntBE(at + 3 + size * i, size)
    return { n, size, base, off, end: off(n) }
  }
  const top = index(index(b[2]).end)
  let chars = 0
  for (let p = top.off(0), last = 0; p < top.off(1);) {
    const v = b[p]
    if (v === 12) p += 2
    else if (v <= 21) { if (v === 17) chars = last; p++ }
    else if (v === 28) { last = b.readInt16BE(p + 1); p += 3 }
    else if (v === 29) { last = b.readInt32BE(p + 1); p += 5 }
    else if (v === 30) { while ((b[p + 1] & 15) !== 15) p++; p += 2 }
    else if (v < 247) p++
    else p += 2
  }
  const ix = index(chars), glyphs = []
  for (let i = 0; i < ix.n; i++) glyphs.push(keep.has(i) ? Buffer.from(b.subarray(ix.off(i), ix.off(i + 1))) : Buffer.from([14]))
  b.fill(0, ix.base + 1, ix.end)
  let pos = 1
  glyphs.forEach((g, i) => {
    b.writeUIntBE(pos, chars + 3 + ix.size * i, ix.size)
    g.copy(b, ix.base + pos); pos += g.length
  })
  b.writeUIntBE(pos, chars + 3 + ix.size * ix.n, ix.size)
}

function woff2(flavor, t) {
  const order = Object.keys(t).filter(k => k !== 'loca').sort().flatMap(k => k === 'glyf' ? ['glyf', 'loca'] : [k])
  const base128 = n => {
    const out = [n & 127]
    while ((n >>>= 7)) out.unshift((n & 127) | 128)
    return out
  }
  const dir = order.flatMap(k => {
    const known = TAGS.indexOf(k)
    if (known < 0) throw new Error('unknown table ' + k)
    return [known | (k === 'glyf' || k === 'loca' ? 0xc0 : 0), ...base128(t[k].length)]
  })
  const raw = Buffer.concat(order.map(k => t[k]))
  const data = brotliCompressSync(raw, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 22, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_FONT },
  })
  const h = Buffer.alloc(48)
  h.write('wOF2', 0, 'latin1'); h.writeUInt32BE(flavor, 4)
  h.writeUInt16BE(order.length, 12)
  h.writeUInt32BE(order.reduce((n, k) => n + ((t[k].length + 3) & ~3), 12 + 16 * order.length), 16)
  h.writeUInt32BE(data.length, 20); h.writeUInt16BE(1, 24)
  const body = Buffer.concat([h, Buffer.from(dir), data])
  const file = Buffer.concat([body, Buffer.alloc((4 - body.length % 4) % 4)])
  file.writeUInt32BE(file.length, 8)
  return file
}

for (const [path, name, mono] of JOBS) {
  const font = readFileSync(path)
  const t = tables(font)
  const cmap = readCmap(t.cmap)
  const pairs = [...new Set(CHARS)].sort((a, b) => a - b).filter(c => cmap.has(c)).map(c => [c, cmap.get(c)])
  const keep = new Set([0, ...pairs.map(p => p[1])])
  t.cmap = writeCmap(pairs)
  for (const k of ['GSUB', 'DSIG', ...(mono ? ['GPOS', 'GDEF'] : [])]) delete t[k]
  if (t.glyf) trimGlyf(t, keep); else trimCff(t['CFF '], keep)
  if (t.post.readUInt32BE(0) !== 0x30000) { t.post = t.post.subarray(0, 32); t.post.writeUInt32BE(0x30000, 0) }
  t.head.writeUInt16BE(t.head.readUInt16BE(16) | 0x800, 16)
  const file = woff2(font.readUInt32BE(0), t)
  writeFileSync(join(OUT, name + '.woff2'), file)
  console.log(`${name}.woff2  ${pairs.length} characters  ${file.length} bytes`)
}
