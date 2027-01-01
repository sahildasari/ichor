# Parts of the build

`site/build.mjs` puts the website together from these:

| File | What it makes |
|---|---|
| `landing.mjs` | the front page |
| `play.mjs` | the page that checks and runs programs |
| `shell.mjs` | what every page shares: top bar, footer, logo, titles and social tags |
| `seo.mjs` | canonical addresses, sitemap, robots, `llms.txt` and structured data |
| `markdown.mjs` | web pages out of the Markdown in `docs/` |
| `ichor.mjs` | coloured Ichor code and compiler output |
| `media.mjs` | MP4 durations, shared with its unit tests |

[How the website works](../README.md)
