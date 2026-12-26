# Handoff

Written 2026-12-26 for the agent that continues this work on another machine. `CLAUDE.md` holds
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
node tests/run.mjs --asan       # after touching runtime/ or src/emit*: skips tests/cli
ICHOR_SANITIZE=1 node tests/run.mjs cli/
node tests/run.mjs --tsan conc
```

## Branches

Each branch contains the one above it. Merge them in this order.

| Branch | Content | State |
|---|---|---|
| `main` | version 1.1.0, video linked in README and site | released state, not tagged |
| `feature/json` | `std/json.ic`: parse, encode, errors with line and column | complete, needs review |
| `feature/lsp` | `ichor lsp` and a VS Code extension | complete, extension never run in VS Code |
| `feature/fast-lines` | faster `split`, `lines` and `find` | tested, needs a timing run |

Checked on 2026-12-26 on `feature/fast-lines`, which contains all of the above: `tsc` clean, 1637 tests
passed and 0 failed, the same programs clean under AddressSanitizer and UndefinedBehaviorSanitizer,
the concurrency tests clean under ThreadSanitizer, 128 documentation samples passed, site built.

**Do not merge or build on `std-json` and `lsp`, or pull requests 1 and 2.** They hold the same
work, but were pushed from a local history that contains private voice recordings and large video
files. The `feature/*` branches are the same changes on the clean history of `main`.

## Strategy

The language works and is fast. What stops someone from using it is what surrounds it, so finish
that before adding language features.

1. **Launch 1.1.0 first.** It is what the video shows. The owner reviews README, video and site.
   On their approval: clean up the old branches (see "Before going public"), tag `v1.1.0`, make the
   repository public, put `site/dist` on GitHub Pages.
2. **Review and merge the three branches**, one pull request each, in order. That is 1.2.0.
   - JSON: every number is an `f64`, so integers above 2^53 lose precision without an error.
     Decide whether to keep that or add an integer variant before release; it is hard to change
     afterwards.
   - LSP: install the extension in a real VS Code and try errors while typing, hover, go to
     definition and completion on a program with several modules.
   - Fast lines: measure on an idle machine. Drop anything that does not measurably help.
3. **Keep going on line reading.** It is the weakest benchmark: 100 million lines took 6.9 s,
   against 2.6 s for Zig, 3.8 s for C and 5.7 s for Rust. The change so far was measured at about
   9% (0.75 s to 0.68 s on 10 million lines), on a machine that was not fully idle. Remaining cost:
   a string allocated per line in `ic_read_line`, and map lookups. Merging the UTF-8 check and the
   copy into one pass was tried and was slower.
4. **Write one real program in Ichor**, such as a text search tool, and keep a list of everything
   that was awkward or missing. Let that list choose the next language work.
5. **Then, by what step 4 shows:** replay for programs with tasks (design proposal first), calling
   C libraries, generic traits, networking, macOS.

Not now: a package manager (there are no packages), a self-hosted compiler, or more speed work on
programs where Ichor already wins.

## Decisions the owner has made

- The repository stays private until they say otherwise. Publishing anything needs their approval.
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
- `media/README.md` is out of date: it describes the first version of the video.

## Known limits

No generic traits, supertraits or generic type aliases. Interfaces cannot be implemented for generic
or built-in types. No package manager, networking or C library calls. Programs with tasks cannot be
recorded. A channel that contains itself is never freed, and some task programs can deadlock.

## Before going public

GitHub keeps the commits of a pull request even after its branch is deleted, so removing `std-json`
and `lsp` does not remove the recordings from the repository. Either ask GitHub Support to purge pull
requests 1 and 2, or create a new repository and push the clean branches and tags to it. Then check:

```sh
git log --all --format= --name-only | grep -E '\.(wav|flac|mp3|m4a|ogg|mp4)$'    # must print nothing
git ls-remote origin                                                       # no refs/pull/1 or /2
```
