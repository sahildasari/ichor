# Handoff

Written 2026-12-26, last updated 2026-12-28, for the agent that continues this work on another machine. `CLAUDE.md` holds
the working rules and `SPEC.md` the contract; this file holds the state and the plan. Update it as
things change, and delete it before the repository becomes public.

## Setup

- Linux x86-64, Node 26, gcc 13. Nothing else has been tested.
- `git clone`, `npm install`, then run the checks below on an untouched checkout before changing
  anything.
- `ffmpeg` and Python with Pillow are needed only for the video, which is finished.

```sh
npx tsc --noEmit
node tests/run.mjs              # add -j N, or part of a path to filter
node tests/docs.mjs             # compiles and runs the samples in README and docs
node site/build.mjs             # builds the website and checks its links
node tests/browser.mjs          # the website's checker against the compiler, 15 s
node tests/js.mjs               # programs as JavaScript, as the website runs them, 7 s; after changing what the language does too
node tests/play.mjs             # the page in Chromium, 40 s; needs Playwright, which npm install does not bring
node tests/run.mjs --asan       # after touching runtime/ or src/emit*: skips tests/cli
ICHOR_SANITIZE=1 node tests/run.mjs cli/
node tests/run.mjs --tsan conc
node tests/replay.mjs           # after touching tasks or the recorder; also with --asan and --tsan
node tests/step.mjs             # after touching src/emit* or the recorder; also with --asan
```

## Branches

**Work on `lsp-1clsbo`.** All of it was merged into `main` on 2026-12-28; `git log origin/main..lsp-1clsbo` lists
what came after. A further merge needs the owner's go-ahead.

| Branch | Content | State |
|---|---|---|
| `main` | version 1.1.0 and everything below | not tagged |
| `feature/json` | `std/json.ic`: parse, encode, errors with line and column | merged |
| `feature/lsp` | `ichor lsp` and a VS Code extension | merged, extension never run in VS Code |
| `feature/fast-lines` | faster `split`, `lines` and `find` | merged, needs a timing run |
| `lsp-1clsbo` | `examples/hunt`, `ichor explain`, the course and its exercises, `docs/about.md`, `Net`, `ichor add`, `ichor fix`, the checker on the website, exact JSON numbers, replay for programs with tasks, `replay --trace` and `--step` | merged 2026-12-27 |
| | after that: the website runs programs (`src/emit_js*.ts`, `runtime/js/rt.js`, `site/src/play/`) | merged 2026-12-28, work goes on here |

Checked on 2026-12-27 on `lsp-1clsbo`, with tasks in `replay --trace` and `--step`: `tsc` clean, 1863 tests passed and 0 failed, 158 documentation
samples passed, the concurrency tests clean under AddressSanitizer, the concurrency tests clean under
ThreadSanitizer, `node tests/replay.mjs` exact in all three builds. `node tests/step.mjs` found 764 programs the same, 39 of them with tasks, also
under AddressSanitizer (those with tasks also under ThreadSanitizer), and 14906 values of variables equal to what `dbg` prints.

On 2026-12-28, with programs running on the website: `tsc` clean, 1863 tests passed and 0 failed, 239 command-line tests clean under the
sanitizers, 158 documentation samples passed, `tests/browser.mjs`, `tests/js.mjs` and `tests/play.mjs` without problems.

**Do not merge or build on `std-json` and `lsp`, or pull requests 1 and 2.** They hold the same
work, but were pushed from a local history that contains private voice recordings and large video
files. The `feature/*` branches are the same changes on the clean history of `main`.

## Strategy

The language works and is fast. What stops someone from using it is what surrounds it, so finish
that before adding language features.

1. **Launch 1.1.0 first.** It is what the video shows. The owner reviews README, video and site.
   On their approval: clean up the old branches (see "Before going public"), tag `v1.1.0`, make the
   repository public, put `site/dist` on GitHub Pages.
2. **Check what was merged from the three `feature/` branches.** That is 1.2.0.
   - JSON: whole numbers are exact since 2026-12-27 (`Int`, `Big`), and `deriving Json` works for
     structs and enums.
   - LSP: install the extension in a real VS Code and try errors while typing, hover, go to
     definition and completion on a program with several modules.
   - Fast lines: measure on an idle machine. Drop anything that does not measurably help.
3. **Keep going on line reading.** It is the weakest benchmark: 100 million lines took 6.9 s,
   against 2.6 s for Zig, 3.8 s for C and 5.7 s for Rust. The change so far was measured at about
   9% (0.75 s to 0.68 s on 10 million lines), on a machine that was not fully idle. Remaining cost:
   a string allocated per line in `ic_read_line`, and map lookups. Merging the UTF-8 check and the
   copy into one pass was tried and was slower.
4. **Real programs in Ichor.** The first is `examples/hunt`, a search tool. Fixed because of it: literal
   types across branches, an unused variable in the generated C, `MemFs.list` on a file, unclear
   messages for braces in strings, and the three gaps of `PLAN.md` item 1. Still awkward, in the order it hurt:
   - fields cannot be moved out of an owned local one at a time; the struct has to be destructured;
   - the generic matcher is 4 to 6.5 times slower than GNU grep; a lazily built automaton would help.
5. **The new video.** Rewritten for people who have never coded: 32 lines, all scenes built, waiting for the
   owner's voice. They live in `media/`, which is not in git; the owner got
   a zip of it on 2026-12-27. Line 30 is out of date in the script and on screen: `ichor add` and `Net` exist now. The owner has a new
   wording: "Ichor is new. There's no Mac version yet, and you won't find many packages to download." When the recordings are in `media/voice/`, run
   `python3 media/soundtrack.py --fit`, then `python3 media/render.py`. The site and the README show the
   first video until then; afterwards change `video` and `videoLength` in `site/config.json`, the link in
   the README and `site/src/poster.png`.
6. **Then follow `PLAN.md`:** nine additions in order of importance, with steps and open decisions. Items 1 and 3 to 8 are done, item 2 in
   part (the page checks programs, it does not run them). Item 9, calling C libraries, was rejected by the owner.
   Not in it: generic traits, macOS.

Not now: a central package registry (there are hardly any packages), a self-hosted compiler, or more speed
work on programs where Ichor already wins.

## Decisions the owner has made

- The repository stays private until they say otherwise. Publishing anything needs their approval.
- No calls to C libraries (decided 2026-12-27). Do not build or design item 9 of `PLAN.md`.
- Voice recordings are never committed. `.gitignore` covers audio files and the rendered mp4.
- README: brief, technical, professional. Short sentences, one code sample, one benchmark table. It
  must not read as AI-written.
- Site and video: yellow or dark yellow as the dominant colour. No glow, particles, badges, emoji or
  rounded feature cards.
- One file per thing: replace a file, do not add a "-new" copy beside it.
- Blood is credited as the inspiration. No text, code or naming is copied from it, and nothing may
  claim that Ichor came first.
- Benchmarks: safety checks stay on, the programs Ichor loses are published too, and the README
  numbers change only when all languages are timed again on one idle machine.
- They prefer short, plain explanations and an honest account of what was not checked.

## Things that are easy to get wrong

- The compiler runs in a worker thread with a large stack, where `process.stdin` is a dummy. `main.ts`
  relays standard input for `ichor lsp`.
- Values marked `cap == 0` in generated C (`ic_list{ptr, n, 0}`) do not own their storage: list
  literals and the stack buffers from `src/emit_view.ts`. Only read-only uses may get one; `onlyRead`
  in that file decides.
- The recorder is compiled in only with `--record` or `--recordable`. Ordinary programs must not
  grow because of it.
- Hash maps use a random key per process. A recording stores the key.
- Exit status 70 is a panic, and 71 a replay that no longer matches its recording.
- `media/` is ignored by git on purpose: the owner keeps the video files and voice recordings off GitHub.
  A fresh clone does not have it. Never add it back.

## Known limits

No generic traits, supertraits or generic type aliases. Interfaces cannot be implemented for generic
or built-in types. No C library calls. Packages come from Git addresses only: no registry, version ranges or local paths. `Net` makes HTTP requests with text bodies only. A replay after
a change to the source accepts different output and nothing else. A channel that contains itself is never freed, and some task programs can deadlock.

## Before going public

GitHub keeps the commits of a pull request even after its branch is deleted, so removing `std-json`
and `lsp` does not remove the recordings from the repository. Either ask GitHub Support to purge pull
requests 1 and 2, or create a new repository and push the clean branches and tags to it. Then check:

```sh
git log --all --format= --name-only | grep -E '\.(wav|flac|mp3|m4a|ogg|mp4)$'    # must print nothing
git ls-remote origin                                                       # no refs/pull/1 or /2
```
