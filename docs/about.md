# What Ichor is

Ichor is a general-purpose programming language that compiles to native executables. It is meant
for programs where C, C++, Go or Rust would be considered: command line tools, data processing,
and other programs that should be fast, start at once and not corrupt memory.

This page describes the problem Ichor addresses, the design, what the compiler does with a
program, what is guaranteed and what is not. To learn the language, go to the [course](learn.md).

## The problem

Read this signature, in the style of many languages:

```
load_report(path: string) -> Report
```

It leaves four questions open.

1. **Who owns the data?** May the function keep `path`, or change it? Who frees the report?
2. **What can go wrong?** Is a missing file an exception, a null, or an error code?
3. **What does it touch?** Does it read only that file, or also the clock, the environment and
   the network?
4. **How do I test it?** Does a test need a real file on a real disk?

The answers are in the body, or in the body of something it calls, or in the documentation if you
are lucky. In Ichor they are in the signature, and the compiler checks them:

```ichor
fn load_report(path: str) -> Report ! IoError | BadLine uses Fs
```

- `path: str` is only read. A function that changes an argument says `inout`, and one that keeps
  it says `own`. The caller owns the returned `Report`.
- `! IoError | BadLine` is the complete list of errors. Ignoring them does not compile.
- `uses Fs` is the complete list of outside services. This function cannot read the clock.
- Because `Fs` is supplied by the caller, a test supplies one that lives in memory.

## The design in five decisions

### 1. References cannot be stored

Memory bugs such as use after free need a reference that outlives the value it points to. Garbage
collectors prevent that at run time. Rust prevents it at compile time, with lifetimes that
sometimes appear in signatures.

Ichor takes a third way, known as *second-class references*: a reference exists only for the length
of a call or a block. It cannot be put in a struct, a list or a variable, and it cannot be
returned. So there are no lifetimes to write, and the compiler can check each function by itself.

The cost is that some structures have to be written differently. A graph is a list of nodes that
refer to each other by index, and a function that finds an element returns its index or a copy.
[Ownership](ownership.md#trade-offs) goes through these cases.

### 2. Every value has one owner

When the owner goes out of scope, the value is freed. You can tell from the source where that
happens. Assigning a list to another variable moves it, and copying one is written `.clone()`, so
an expensive copy is always visible.

### 3. Errors are part of the type

There are no exceptions. A function that can fail lists its error types, and the caller handles
them, replaces them with a fallback or passes them on. Bugs are kept separate from errors: an index
out of range or an integer overflow is a *panic*, which stops the program with the source location.

### 4. The outside world is passed in

Files, the console, the clock, environment variables and random numbers are *capabilities*. Only
`main` starts with them, and a function that needs one declares it. Four things follow:

- A test replaces the file system or the clock with one line.
- `ichor audit` can list everything a program is able to reach, because nothing is hidden.
- A package can only reach what you allowed it to. An update that reaches for more does not compile.
- `ichor run --record` can write down everything a program was given, and `ichor replay` can repeat
  the run exactly.

### 5. Checks are always on

Integer overflow, array bounds and division by zero are checked in every build, including
`--release`. The compiler moves checks out of loops where it can, and the published
[benchmarks](../README.md#benchmarks) are measured with them on.

## From source to executable

```
main.ic                the files it imports are loaded too
  │  lexer, parser     syntax tree
  │  type checker      types, traits, error sets, capabilities, exhaustive matches
  │  ownership check   moves, borrows, overlapping access; decides where values are freed
  │  C generator       one C function for each function and each set of generic arguments
  ▼
one C11 file           together with the runtime: strings, lists, maps, tasks
  │  gcc               quick build, or -O3 with link-time optimisation for --release
  ▼
native executable      no virtual machine, no garbage collector
```

- An error in any of the first three steps stops the compilation. `ichor check` runs only those.
- The compiler is written in TypeScript and runs on Node without other packages. The runtime is C.
- Generic functions are *monomorphised*: `max` for `i64` and `max` for `str` become separate C
  functions, and a closure passed to `map` usually ends up inlined.
- Where a value may or may not have been moved, depending on the path taken, a flag on the stack
  records it. The C compiler removes the flags whose value is known.
- `ichor emit-c main.ic` prints the C, so you can check all of this yourself.

## What is guaranteed

If a program compiles, and the compiler has no bug that affects it:

| Guarantee | How |
|---|---|
| no use after free, double free or dangling reference | ownership check, at compile time |
| no null | there is no null value; absence is `Option<T>` |
| no reading or writing outside a list or string | bounds check, at run time |
| no silent integer overflow | overflow check, at run time |
| no unhandled error | error sets, at compile time |
| no data race between tasks | tasks only read what they share, at compile time |
| no hidden access to files, network, clock, environment or randomness | capabilities, at compile time |
| no task that outlives the block that started it | structured concurrency |

## What is not guaranteed

- **Correct logic.** An index can be in range and still be the wrong one.
- **No deadlocks.** Two tasks can wait for each other forever.
- **No panics.** A failed run time check stops the program. It does not continue with bad data, and
  the panic cannot be caught.
- **No leaks at all.** A channel that contains itself is never freed. It is the one known case.
- **A bug-free compiler.** Ichor is new and has not been used in production. The test suite and its
  sanitizer runs are described in the [README](../README.md#status).

## When to use something else

- You need to call C libraries, or a large choice of ready packages. [Packages](packages.md) work, but
  the language is too new to have many. It can make HTTP requests, but not run a server or open other connections.
- You need Windows or macOS. Only x86-64 Linux has been tested.
- You need a language with years of production use behind it.
- Your program is mostly a web of objects that point to each other, and indices would not do.

## Compared with languages you may know

| If you know | What is familiar | What is different |
|---|---|---|
| Python | short programs, inferred local types, maps and lists built in | types in signatures, a compile step, integers have a size |
| Go | small language, fast builds, `defer`, channels | no garbage collector, no `nil`, errors cannot be ignored, generics and enums everywhere |
| Rust | ownership, moves, enums, `match`, traits, `?` | no lifetimes or stored references, `inout` and `own` in place of `&mut` and by-value, capabilities |
| C or C++ | native code, control over layout and copies | no pointers, no undefined behaviour, no headers, no manual freeing |

The ideas have earlier homes: value semantics as in Hylo, capability passing as in Koka and Effekt,
error sets as in Zig, structured concurrency as in Trio, and testable services as in
[Blood](https://github.com/anomalyco/blood), which prompted the project.

## Next

- [Learn Ichor](learn.md): twelve lessons with exercises.
- [Getting started](getting-started.md): install it and run a first program.
- [Specification](../SPEC.md): the exact rules.
