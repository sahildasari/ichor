# Parts of the build

`site/build.mjs` puts the website together from these:

| File | What it makes |
|---|---|
| `landing.mjs` | the front page |
| `play.mjs` | the page that checks and runs programs |
| `shell.mjs` | what every page shares: top bar, footer, logo |
| `markdown.mjs` | web pages out of the Markdown in `docs/` |
| `ichor.mjs` | coloured Ichor code and compiler output |

[How the website works](../README.md)
