# Packages

A package is a Git repository with Ichor modules in it. Your program says which packages it uses and
what each of them may reach: files, the network, the clock, the environment, randomness, the console.
A package that reaches for anything else does not compile, so an update cannot start reading your
files without you saying yes.

## Use a package

```
$ ichor add https://git.example.com/ana/textkit
textkit v1.0.0 (commit 03cd02152444)
It reaches nothing outside the program.

1 package is ready.
```

```ichor
import textkit                    // the package's lib.ic
import textkit.words.{count}      // its words.ic

fn main() {
    println(textkit.shout("hey"))
    println(count("a b c"))
}
```

`ichor add` takes the newest version, which is the highest tag such as `v1.2.0`. `--rev v1.0.0` picks
another tag or a full commit. It is the only command that goes online. `run`, `build`, `check` and
`test` use what is already there.

## Update a package

`ichor add textkit` moves to the newest version. Here the new one has learned to read files:

```
$ ichor add textkit
textkit v1.0.0 -> v1.1.0 (commit 6d0e98d41714)
It can reach something that is not allowed yet:

Fs
  read (computed)  .ichor/packages/textkit/words.ic:2  count_file

Allow this? [y/N]
```

Each line is a place in the package's source and the functions that lead there. Anything but `y` or `yes` leaves the
project as it was. Nothing from a package is run by `ichor add`.

In a script, where nobody can answer, `--allow Fs.read,Clock` names what is fine in advance.

## The two files

`ichor add` writes both. Keep both with your project.

`ichor.toml` is yours to edit:

```toml
[dependencies]
textkit = { git = "https://git.example.com/ana/textkit", rev = "v1.1.0" }

[permissions]
textkit = ["Fs.read"]
```

`[permissions]` lists methods (`"Fs.read"`) or whole capabilities (`"Fs"`). Packages that are not
listed may only compute. Take a permission away and the build stops:

```
error[E0513]: the package `textkit` reaches `Fs.read`, which it has no permission for
```

`ichor.lock` holds the commit and a hash of the files of every package. It is not for editing. Every
build compares the installed files with it, so a changed file is an error (`E0205`).

The packages themselves are in `.ichor/packages/`, as plain source. After cloning a project, run
`ichor add` without a name to download them. You can also commit `.ichor/packages/`; the
project then builds without any download. Otherwise add `.ichor/` to `.gitignore`.

## Write a package

```
textkit/
  ichor.toml       name = "textkit"
  lib.ic           import textkit
  words.ic         import textkit.words
  tests/           not installed
  examples/        not installed
```

- `name` is required: lowercase letters, digits and `_`. It is what users write after `import`.
- Inside the package, `import words` means its own `words.ic`. It cannot see modules of the program that uses it.
- Publish a version by tagging it: `git tag v1.0.0`, then push the tag.
- `ichor audit lib.ic` shows what the module can reach, which is what its users will be asked about.
- A package may use other packages. List them in its `ichor.toml`; add them with `ichor add` there.
  Permissions are always decided by the program at the end, for every package separately.

Ask for little. A package that returns text, and lets the program write it, needs no permission at all.

## What a permission does and does not tell you

- It covers **everything in the package**, also functions you never call, and also what it does through
  another package.
- It says **which method, not which file or address**. `Fs.read` allows reading any file. Read the
  places that `ichor add` shows before you agree.
- A package without permissions can still give **wrong results**, run forever, or panic. What it
  returns is data: if your program writes it to a file or a shell script, that is your program's doing.
- If your program passes a package a function that reads files, that is your permission in use and not
  the package's.
- The lock file proves that the files are **the same as before**. It does not prove that they were good.

## Limits

- One version of each package in a program. If two packages need different ones, `ichor add` says so, and
  the version in your own `ichor.toml` counts.
- No version ranges, no registry to search, no renaming on import, and no packages from a directory next door.
- Addresses start with `https://`, `ssh://` or `file://`. Packages may themselves only depend on `https://` ones.
- `git` has to be installed for `ichor add`. Private repositories work if `git` can already open them
  without asking for a password.
