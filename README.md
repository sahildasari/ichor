<div align="center">

# Ichor

**A fast, memory-safe programming language that catches mistakes before your program runs.**

<a href="package.json"><img alt="version: 1.1.0" src="https://img.shields.io/badge/version-1.1.0-ffcb05?style=flat-square&labelColor=1d1404"></a>
<a href="tests/README.md"><img alt="tests: 1863" src="https://img.shields.io/badge/tests-1863-ffcb05?style=flat-square&labelColor=1d1404"></a>
<img alt="platform: Linux x86-64" src="https://img.shields.io/badge/platform-Linux_x86--64-ffcb05?style=flat-square&labelColor=1d1404">
<a href="docs/getting-started.md"><img alt="needs: Node 26+ and gcc" src="https://img.shields.io/badge/needs-Node_26%2B_and_gcc-ffcb05?style=flat-square&labelColor=1d1404"></a>
<a href="package.json"><img alt="runtime dependencies: 0" src="https://img.shields.io/badge/runtime_dependencies-0-ffcb05?style=flat-square&labelColor=1d1404"></a>
<a href="LICENSE"><img alt="license: MIT" src="https://img.shields.io/badge/license-MIT-ffcb05?style=flat-square&labelColor=1d1404"></a>

<a href="src/README.md"><img alt="compiler: TypeScript" src="https://img.shields.io/badge/compiler-TypeScript-3178c6?style=flat-square&logo=typescript&logoColor=white"></a>
<a href="runtime/README.md"><img alt="runtime: C11" src="https://img.shields.io/badge/runtime-C11-00599c?style=flat-square&logo=c&logoColor=white"></a>
<a href="std/README.md"><img alt="standard library: Ichor" src="https://img.shields.io/badge/standard_library-Ichor-ffcb05?style=flat-square"></a>
<a href="site/README.md"><img alt="website: JavaScript" src="https://img.shields.io/badge/website-JavaScript-f7df1e?style=flat-square&logo=javascript&logoColor=f7df1e"></a>

[Get started](docs/getting-started.md) · [Learn it](docs/learn.md) · [Docs](docs/README.md) · [Examples](examples/README.md) · [Contribute](CONTRIBUTING.md)

<video src="https://cdn.hackclub.com/01a2bec5-8062-7906-a4fc-6e499727bdeb/ichor-demo%281%29.mp4" controls width="100%">
<a href="https://cdn.hackclub.com/01a2bec5-8062-7906-a4fc-6e499727bdeb/ichor-demo%281%29.mp4"><img alt="Watch the Ichor demo" src="docs/demo.webp"></a>
</video>

[Play the whole video](https://cdn.hackclub.com/01a2bec5-8062-7906-a4fc-6e499727bdeb/ichor-demo%281%29.mp4) (4:35, with sound)

</div>

## Try it

On Ubuntu, Debian, Zorin OS or Linux Mint, paste this into a terminal. Skip step 1 or 2 if you have those already.

```sh
# 1. git, curl and gcc
sudo apt update && sudo apt install -y git curl build-essential

# 2. Node 26
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh | bash
source ~/.nvm/nvm.sh
nvm install 26

# 3. Ichor
git clone https://github.com/sahildasari/ichor.git
cd ichor
echo "export PATH=\"$PWD/bin:\$PATH\"" >> ~/.bashrc    # lets you type ichor in any folder
source ~/.bashrc
ichor run examples/hello.ic
```

On another Linux, install git, curl and gcc with its own package manager.

If you use zsh, write `~/.zshrc` in place of `~/.bashrc`. If you move the folder, run the `echo` line again from its new place.

## What it looks like

```ichor
struct Rejected { line: i64 }

fn total(path: str) -> i64 ! IoError | Rejected uses Fs {
    var sum = 0
    for (i, line) in Fs.read(path)?.lines().enumerate() {
        sum += i64.parse(line) else raise Rejected { line: i64.sat(i) + 1 }
    }
    sum
}

test "a malformed line is reported by number" {
    var fs = MemFs.new()
    with Fs = &fs {
        Fs.write("in.txt", "4\nx")?
        let bad = total("in.txt") catch {
            Rejected { line } => line,
            IoError { reason, .. } => panic(reason),
        }
        assert bad == 2
    }
}
```

The first line of `total` tells you everything it can do:

| Part | Meaning |
|---|---|
| `path: str` | reads the path, does not keep it |
| `-> i64` | gives back a whole number |
| `! IoError \| Rejected` | can only return these two errors |
| `uses Fs` | touches files and nothing else |

The compiler checks all of it. The test swaps in files that live in memory, so it never touches the disk.

## Why Ichor

- **Memory-safe.** Every value has one owner. There is no garbage collector and there are no lifetimes to write.
- **No surprise errors.** A function lists every error it can return, and you have to deal with each one.
- **No hidden access.** Files, network, clock and randomness show up in the signature. `ichor audit` lists them for a whole program.
- **Replay a crash.** Record a run, repeat it exactly, then step backward to the line that caused it.
- **Tests built in.** `test` and `prop` blocks are part of the language, and failing inputs are shrunk for you.

New to all this? [What Ichor is](docs/about.md) explains the ideas in plain words, and says when to use something else.

## Commands

| Command | What it does |
|---|---|
| `ichor run FILE` | compile and run |
| `ichor test FILE` | run its tests |
| `ichor check FILE` | look for mistakes without running |
| `ichor build FILE --release` | make a fast executable |
| `ichor explain E0401` | explain an error, with an example and a fix |

There are more: [every command and option](docs/cli.md).

## Benchmarks

Average time over ten programs, with Ichor as 1. Lower is faster.

| Ichor | C | Rust | Zig | C++ | Go | Python | Perl |
|---:|---:|---:|---:|---:|---:|---:|---:|
| **1.00** | 1.06 | 1.14 | 1.16 | 1.17 | 1.49 | 27 | 49 |

Ichor does not win everywhere. Reading 100 million lines takes it 6.9 s, against 2.6 s for Zig and 3.8 s for C.
[All results and how they were measured](bench/README.md).

## Status

<!-- STATUS:BEGIN -->
Version 1.1.0. The language is new and has not been used in production.

The test suite has 1863 tests, all passing. Tests that execute programs also pass under
AddressSanitizer and UndefinedBehaviorSanitizer, and the concurrency tests under ThreadSanitizer.

Not supported: macOS and Windows, calling C libraries, a package registry (packages come from Git
addresses), generic traits, supertraits, generic type aliases, interface implementations for
generic or built-in types, and methods as function values. A channel that contains itself is never freed.
<!-- STATUS:END -->

## Find your way around

| Folder | What is in it |
|---|---|
| [`docs/`](docs/README.md) | guides, the course and the reference |
| [`examples/`](examples/README.md) | complete programs to read and run |
| [`exercises/`](exercises/README.md) | one exercise for each lesson |
| [`src/`](src/README.md) | the compiler, in TypeScript |
| [`std/`](std/README.md) | the standard library, in Ichor |
| [`runtime/`](runtime/README.md) | the C code linked into every program |
| [`tests/`](tests/README.md) | the test suite |
| [`bench/`](bench/README.md) | the benchmarks |
| [`editors/`](editors/README.md) | VS Code and Vim support |
| [`site/`](site/README.md) | the website |
| [`design/`](design/README.md) | how the harder parts work, and why |

Want to change something? Start with [CONTRIBUTING.md](CONTRIBUTING.md). The exact rules of the language are in
[SPEC.md](SPEC.md).

## Credits

Inspired by [Blood](https://github.com/anomalyco/blood), whose testable services and built-in property tests
prompted the project. Capability passing follows Koka and Effekt, value semantics Hylo, error sets Zig, and
structured concurrency Trio. The implementation shares no code with any of them.

[MIT licensed](LICENSE).
