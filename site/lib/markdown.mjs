// The part of Markdown that docs/*.md, SPEC.md and README.md use: headings, paragraphs, lists,
// tables, fenced code, inline code, links, bold and emphasis. Anything else stops the build.

import { esc, highlight } from './ichor.mjs'

/** GitHub's heading ids, so links written for GitHub keep working here. */
export function slug(text, seen) {
  const base = text.toLowerCase().replace(/&[a-z]+;/g, m => ({ '&lt;': '', '&gt;': '' })[m] ?? '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-')
  const n = seen.get(base) ?? 0
  seen.set(base, n + 1)
  return n ? `${base}-${n}` : base
}

export function inline(text, link) {
  const held = []
  const hold = html => `\x00${held.push(html) - 1}\x00`
  let s = text
    .replace(/\\([|`*_\\<>])/g, (_, c) => hold(esc(c)))
    .replace(/(`+)(.+?)\1/g, (_, _t, c) => hold(`<code>${esc(c.replace(/\x00(\d+)\x00/g, (_m, i) => '\\' + held[i].replace(/&lt;/g, '<').replace(/&gt;/g, '>')).replace(/\\\|/g, '|').trim())}</code>`))
    .replace(/&(lt|gt|amp);/g, (m) => hold(m))
  s = esc(s)
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
    const to = link(href)
    return to ? hold(`<a href="${esc(to)}">`) + label + hold('</a>') : label
  })
  s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
  while (/\x00\d+\x00/.test(s)) s = s.replace(/\x00(\d+)\x00/g, (_, i) => held[i])
  return s
}

/** Returns { title, html, toc: [{ level, id, text }] }. */
export function render(md, { link, dropTitle = true } = {}) {
  const lines = md.replace(/<!--[\s\S]*?-->\n?/g, '').split('\n')
  const seen = new Map(), toc = []
  let title = ''
  const text = s => inline(s, link)

  const fence = (at, indent) => {
    const lang = lines[at].trim().slice(3)
    const body = []
    let i = at + 1
    while (!lines[i].trim().startsWith('```')) body.push(lines[i++].slice(indent))
    const src = body.join('\n')
    const html = lang === 'ichor' ? highlight(src) : body.map(l => `<span class="l">${esc(l) || ' '}</span>`).join('')
    return [`<pre class="${lang === 'ichor' ? 'ic' : 'plain'}" tabindex="0"><code>${html}</code></pre>`, i + 1]
  }

  const cells = row => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(c => c.trim())

  function blocks(at, indent) {
    let html = '', i = at
    while (i < lines.length) {
      const raw = lines[i]
      if (!raw.trim()) { i++; continue }
      const depth = raw.match(/^ */)[0].length
      if (depth < indent) break
      const line = raw.slice(indent)
      let m
      if (line.startsWith('```')) { const [h, next] = fence(i, indent); html += h; i = next }
      else if ((m = line.match(/^(#{1,4}) (.*)$/))) {
        const level = m[1].length
        const id = slug(m[2].replace(/`/g, ''), seen)
        // `### E0401 — ...` is also reachable as #e0401
        const code = m[2].match(/^E\d{4}/)
        if (level === 1) { title = m[2]; if (!dropTitle) html += `<h1 id="${id}">${text(m[2])}</h1>` }
        else {
          toc.push({ level, id, text: text(m[2]).replace(/<\/?a[^>]*>/g, '') })
          html += `<h${level} id="${id}">${code ? `<span id="${code[0].toLowerCase()}"></span>` : ''}${text(m[2])}</h${level}>`
        }
        i++
      }
      else if (line.startsWith('|') && /^\|[\s:|-]+\|$/.test((lines[i + 1] ?? '').trim())) {
        const align = cells(lines[i + 1]).map(c => c.endsWith(':') ? ' class="n"' : '')
        const row = (tag, r) => `<tr>${cells(r).map((c, k) => `<${tag}${align[k] ?? ''}>${text(c)}</${tag}>`).join('')}</tr>`
        html += `<div class="table" tabindex="0"><table><thead>${row('th', lines[i])}</thead><tbody>`
        for (i += 2; (lines[i] ?? '').trim().startsWith('|'); i++) html += row('td', lines[i])
        html += '</tbody></table></div>'
      }
      else if ((m = line.match(/^([-*]|\d+\.) +/))) {
        const ordered = /\d/.test(m[1])
        const item = ordered ? /^\d+\. +/ : /^[-*] +/
        html += ordered ? '<ol>' : '<ul>'
        while (i < lines.length) {
          const l = lines[i]
          if (!l.trim()) {
            const next = lines.slice(i).find(x => x.trim()) ?? ''
            if (next.match(/^ */)[0].length === indent && item.test(next.slice(indent))) { i++; continue }
            break
          }
          const k = l.slice(indent).match(item)
          if (!k || l.match(/^ */)[0].length !== indent) break
          const inner = indent + k[0].length
          lines[i] = ' '.repeat(inner) + l.slice(inner)
          const [h, next] = blocks(i, Math.min(inner, indent + (ordered ? 3 : 2)))
          html += `<li>${h.replace(/^<p>([\s\S]*?)<\/p>/, '$1')}</li>`
          i = next
        }
        html += ordered ? '</ol>' : '</ul>'
      }
      else if (/^---+$/.test(line)) { html += '<hr>'; i++ }
      else if (/^(>|<|!\[)/.test(line)) throw new Error(`markdown not supported by site/lib/markdown.mjs: ${line}`)
      else {
        const para = [line.trim()]
        i++
        while (i < lines.length && lines[i].trim() && !/^\s*(```|#{1,4} |\||([-*]|\d+\.) )/.test(lines[i]) &&
          lines[i].match(/^ */)[0].length >= indent) para.push(lines[i++].trim())
        html += `<p>${text(para.join(' '))}</p>`
      }
    }
    return [html, i]
  }

  let html = '', at = 0
  while (at < lines.length) {
    const [h, next] = blocks(at, 0)
    html += h
    at = Math.max(next, at + 1)
  }
  return { title, html, toc }
}
