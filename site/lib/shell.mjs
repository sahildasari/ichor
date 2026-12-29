// The parts every page shares: head, top bar, footer, the mark.

import { esc } from './ichor.mjs'
import { canonical, imageUrl, jsonLd, origin } from './seo.mjs'

// The drop of the trailer, as a polygon, with a lowercase i cut out of it.
const DROP = Array.from({ length: 72 }, (_, i) => {
  const a = 2 * Math.PI * i / 72
  return `${(50 + Math.sin(a) * Math.sin(a / 2) ** 1.6 * 50).toFixed(1)},${(50 - Math.cos(a) * 50).toFixed(1)}`
}).join(' ')
export const markSvg = (ink, ground, attrs = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="14 0 72 100" ${attrs}><polygon points="${DROP}" fill="${ink}"/>` +
  `<path d="M45 35h10v10H45zM45 54h10v30H45z" fill="${ground}"/></svg>`

export function shell({ title, description, root, page, site, body, script, path, robots = 'index,follow', ld }) {
  const nav = [
    ['language', 'Language', root + '#ownership'],
    ['speed', 'Speed', root + '#speed'],
    ['start', 'Get started', root + 'docs/getting-started.html'],
    ['examples', 'Examples', root + 'examples/'],
    ['docs', 'Docs', root + 'docs/'],
    ['play', 'Try it', root + 'play/'],
    ...(site.repo ? [['source', 'Source', site.repo]] : []),
  ]
  const home = root || './'
  const url = path ? canonical(site, path) : ''
  const image = imageUrl(site)
  const seo = origin(site) ? `
<link rel="canonical" href="${esc(url)}">
<meta name="robots" content="${esc(robots)}">
<meta property="og:type" content="${page === 'landing' ? 'website' : 'article'}">
<meta property="og:site_name" content="Ichor">
<meta property="og:locale" content="en_US">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(url)}">
<meta property="og:image" content="${esc(image)}">
<meta property="og:image:alt" content="Ichor">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${esc(image)}">
${ld ? jsonLd(ld) : ''}` : `
<meta name="robots" content="${esc(robots)}">`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="theme-color" content="#ffcb05">
<link rel="icon" href="${root}assets/mark.svg" type="image/svg+xml">${seo}
<link rel="preload" href="${root}assets/inter-display-black.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${root}assets/style.css">
</head>
<body class="${page}">
<a class="skip" href="#main">Skip to content</a>
<header class="bar">
<a class="home" href="${home}">${markSvg('currentColor', 'var(--yellow)', 'width="20" height="28" aria-hidden="true"')}Ichor</a>
<nav aria-label="Site">${nav.map(([id, label, href]) =>
    `<a href="${href}"${id === page ? ' aria-current="true"' : ''}>${label}</a>`).join('')}</nav>
</header>
<main id="main">
${body}
</main>
<footer class="foot">
<p>Ichor ${esc(site.version)}. MIT licence.</p>
<p>Inspired by <a href="${site.blood}">Blood</a>.</p>
<p>Set in Inter and JetBrains Mono, under the <a href="${root}assets/OFL.txt">SIL Open Font License</a>.</p>
</footer>
${(script === true ? ['site.js'] : script || []).map(f => f.endsWith('play.js') ? `<script src="${f}" type="module"></script>\n` : `<script src="${root}assets/${f}" defer></script>\n`).join('')}</body>
</html>
`
}
