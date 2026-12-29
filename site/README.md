# The Ichor website

A static site: plain HTML, CSS and a few scripts, no framework, no request to another host. The
build needs Node only.

```sh
node site/build.mjs                    # writes site/dist/ (ignored by git)
node site/serve.mjs                    # http://localhost:4173/
node site/serve.mjs --base /ichor/     # the same below a path, as GitHub Pages serves a project
```

## Putting it online

`vercel.json` in the top folder tells Vercel how to build it. Import the repository there and leave every setting as it is.
Each push to `main` then updates the site.

## Where the content comes from

| On the site | Source |
|---|---|
| documentation | `docs/*.md` and `SPEC.md` |
| example programs and their output | `examples/`, `examples/expected/`, the table in `examples/README.md` |
| benchmark numbers, the shrinking steps | `site/src/data.json` |
| status | the marked block in `README.md` |
| the notes under the benchmarks | the marked block in `bench/README.md` |
| video | `video` in `config.json`: an `https:` address, a file of this repository, or empty for no trailer |
| the page that checks and runs programs | the front end and `emit_js*.ts` in `src/`, `runtime/js/rt.js`, `std/`, `site/src/play/`, put together by `site/lib/play.mjs` |
| search | built from the documentation, `site/src/docs.js` |
| titles, sitemap, social cards | `site/lib/seo.mjs`, `site/config.json` (`url`) |
| programs on the landing page | `site/src/samples.mjs` |
| their output | `site/src/captured.json`, recorded from `bin/ichor` |

After a release, or after changing a sample, record the outputs again and rebuild:

```sh
node site/tools/capture.mjs
node site/build.mjs
```

Never edit `captured.json` by hand.

## The sandbox

The page `play/` compiles a program to JavaScript and runs it in a worker, inside a frame with
`sandbox="allow-scripts"` and a content policy without any address (`src/play/sandbox.js`). The program cannot
reach the page, storage or the network. It is stopped after 30 seconds or a million characters of output. A link
made by the page holds the whole program behind the `#`, which browsers do not send to the server; opening it
does not run it.

`node tests/play.mjs` checks this in Chromium. If the server that hosts the site sends a content policy of its
own, it has to allow `blob:` scripts and workers and inline scripts for `play/`, because the frame inherits it.

## Settings

`site/config.json`. `url` is the public address of the site, used for canonical links, the
sitemap, social cards and `llms.txt`. `repo` is the public address of the repository. While it
is empty, the links that need it are left out. `posterAt` is the second of the trailer used as
its still (needs `ffmpeg` at build time; without it the build uses `poster`).

The build writes `robots.txt`, `sitemap.xml` and `llms.txt` into `site/dist/`. Each page has a
title, a description, Open Graph and Twitter tags, and JSON-LD. The front page also has a
Questions section whose answers come from the documentation.

## Fonts

Inter and JetBrains Mono, under the SIL Open Font License (`src/fonts/OFL.txt`), reduced to the
characters the site uses by `site/tools/pack-fonts.mjs`.
