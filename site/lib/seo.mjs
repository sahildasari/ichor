// Search and answer-engine metadata: canonical addresses, sitemap, robots, structured data.
// Facts here come from README.md, docs/about.md and docs/getting-started.md.

import { esc } from './ichor.mjs'

export const origin = site => (site.url || '').replace(/\/$/, '')

/** Absolute address of a built file. Directory indexes keep their trailing slash. */
export function canonical(site, path) {
  const base = origin(site)
  if (!base) return ''
  if (path === 'index.html') return base + '/'
  if (path.endsWith('/index.html')) return base + '/' + path.slice(0, -'index.html'.length)
  return base + '/' + path
}

export function imageUrl(site) {
  const base = origin(site)
  return base ? base + '/media/poster.png' : ''
}

const plainMd = s => s
  .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  .replace(/[`*_]/g, '')
  .replace(/\s+/g, ' ')
  .trim()

const clip = s => s.length <= 160 ? s : s.slice(0, 157).replace(/\s+\S*$/, '') + '…'

/** Opening prose of a Markdown page, as a meta description. Lists and tables fall back. */
export function describeMarkdown(md, fallback) {
  const blocks = md
    .replace(/^#[^\n]*\n+/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split(/\n\n+/)
    .map(p => p.trim())
    .filter(Boolean)
  const first = blocks[0] || ''
  if (!first || /^[#|`\-*]/.test(first)) return clip(plainMd(fallback))
  let text = first
  if (text.endsWith(':') && blocks[1] && /^[-*]/.test(blocks[1])) text += ' ' + blocks[1].replace(/^[-*]\s+/gm, '')
  return clip(plainMd(text))
}

export const FAQ = [
  ['What is Ichor?',
    'Ichor is a general-purpose programming language that compiles to native executables. It is meant for programs where C, C++, Go or Rust would be considered: command line tools, data processing, and other programs that should be fast, start at once and not corrupt memory.'],
  ['Does Ichor use a garbage collector or lifetime annotations?',
    'No. Every value has one owner. There is no garbage collector and there are no lifetimes to write. A reference exists only for the length of a call or a block.'],
  ['What does a function signature say?',
    'A function lists every error it can return, and the files, network, clock, environment and randomness it may touch. The compiler checks both.'],
  ['How do I install Ichor?',
    'You need Node 26 or newer and gcc. Ichor is developed and tested on x86-64 Linux with gcc 13; other systems are untested. Clone the repository and run the compiler from that checkout.'],
  ['Can I try Ichor without installing it?',
    'Yes. The Try it page checks and runs a program in the browser. Installed Ichor is faster, because it makes machine code.'],
  ['When should I use something else?',
    'If you need Windows or macOS, calling C libraries, a large choice of ready packages, or a language with years of production use. Ichor is new and has not been used in production.'],
]

export function faqHtml() {
  return `<dl class="faq">${FAQ.map(([q, a]) => `<div><dt>${esc(q)}</dt><dd>${esc(a)}</dd></div>`).join('')}</dl>`
}

export function robotsTxt(site) {
  const base = origin(site)
  return `User-agent: *\nAllow: /\n${base ? `\nSitemap: ${base}/sitemap.xml\n` : ''}`
}

export function sitemapXml(site, paths) {
  const urls = paths.map(path => `  <url><loc>${esc(canonical(site, path))}</loc></url>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`
}

export function llmsTxt(site, pages) {
  const base = origin(site)
  const lines = pages.map(([path, title, note]) => `- [${title}](${canonical(site, path)}): ${note}`)
  return `# Ichor\n\n> Ichor is a compiled, memory-safe systems language without a garbage collector or lifetime annotations. A function’s signature says what can go wrong and what it may touch.\n\nVersion ${site.version}. The language is new and has not been used in production. Only x86-64 Linux has been tested.\n\n## Pages\n\n${lines.join('\n')}\n${site.repo ? `\n## Source\n\n- [Repository](${site.repo})\n` : ''}${base ? `\n## Optional\n\n- [Sitemap](${base}/sitemap.xml)\n` : ''}`
}

export function jsonLd(data) {
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`
}

export function websiteLd(site, description) {
  const base = origin(site)
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        name: 'Ichor',
        url: base + '/',
        description,
        inLanguage: 'en',
      },
      {
        '@type': 'SoftwareApplication',
        name: 'Ichor',
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Linux',
        softwareVersion: site.version,
        description,
        url: base + '/',
        downloadUrl: site.repo || undefined,
        license: 'https://opensource.org/licenses/MIT',
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      },
      {
        '@type': 'FAQPage',
        mainEntity: FAQ.map(([q, a]) => ({
          '@type': 'Question',
          name: q,
          acceptedAnswer: { '@type': 'Answer', text: a },
        })),
      },
    ],
  }
}

export function articleLd(site, { title, description, path, crumbs }) {
  const url = canonical(site, path)
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'TechArticle',
        headline: title,
        description,
        url,
        inLanguage: 'en',
        isPartOf: { '@type': 'WebSite', name: 'Ichor', url: origin(site) + '/' },
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: crumbs.map((c, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          name: c.name,
          item: canonical(site, c.path),
        })),
      },
    ],
  }
}
