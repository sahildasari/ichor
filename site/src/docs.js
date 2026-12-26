// Search in the documentation. INDEX comes from search-index.js: [page, heading, address, text].
const box = document.querySelector('.search'), field = box.querySelector('input')
const list = document.getElementById('hits'), found = document.getElementById('found')
box.hidden = false
const data = INDEX.map(e => ({ e, head: e[1].toLowerCase(), all: (e[0] + ' ' + e[1] + ' ' + e[3]).toLowerCase() }))

field.addEventListener('input', () => {
  const words = field.value.toLowerCase().split(/\s+/).filter(Boolean)
  list.replaceChildren()
  list.hidden = !words.length
  if (!words.length) { found.textContent = ''; return }
  const score = d => words.reduce((n, w) => n + (d.head === w ? 12 : d.head.startsWith(w) ? 6 : d.head.includes(w) ? 4 : 1), 0)
  const hits = data.filter(d => words.every(w => d.all.includes(w))).map(d => [score(d), d.e]).sort((a, b) => b[0] - a[0]).slice(0, 12)
  for (const [, [page, heading, href, text]] of hits) {
    const at = Math.max(0, text.toLowerCase().indexOf(words[0]) - 30)
    const a = document.createElement('a')
    a.href = href
    const small = document.createElement('small')
    small.textContent = page
    const p = document.createElement('span')
    p.textContent = (at ? '…' : '') + text.slice(at, at + 90)
    a.append(small, heading, p)
    list.appendChild(document.createElement('li')).append(a)
  }
  found.textContent = hits.length ? `${hits.length} results` : 'Nothing found'
  if (!hits.length) list.appendChild(document.createElement('li')).textContent = 'Nothing found.'
})
addEventListener('keydown', e => {
  if (e.key === '/' && !/^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) { e.preventDefault(); field.focus() }
  if (e.key === 'Escape' && document.activeElement === field) { field.value = ''; field.dispatchEvent(new Event('input')) }
  if (e.key === 'Enter' && document.activeElement === field) list.querySelector('a')?.click()
})
