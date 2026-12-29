# Benchmarks

Ten small programs, each written in Ichor and in other languages with the same algorithm, plus one big
file-reading test.

## Run them

```sh
node bench/run.mjs              # Ichor against C, needs only gcc
node bench/run.mjs sieve        # one of them
node bench/langs.mjs            # every language installed on your machine
```

## Results

<!-- BENCH:BEGIN -->
Time in milliseconds, best of up to 12 runs, lower is better. The last line is the geometric mean.

| Program | Ichor | C | Rust | C++ | Zig | Go | Python | Perl |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| binary_trees | 99 | 175 | 194 | 208 | 224 | 258 | 1,179 | 4,395 |
| fannkuch | 146 | 134 | 151 | 140 | 175 | 162 | 4,900 | 12,468 |
| nbody | 212 | 190 | 186 | 218 | 149 | 253 | 15,155 | 30,272 |
| sieve | 260 | 283 | 253 | 280 | 308 | 281 | 9,172 | 31,109 |
| spectral_norm | 140 | 140 | 153 | 140 | 154 | 152 | 21,794 | 35,319 |
| word_count | 141 | 142 | 245 | 195 | 117 | 175 | 1,748 | 2,602 |
| sorting | 129 | 407 | 159 | 287 | 331 | 511 | 1,208 | 2,046 |
| text | 125 | 87 | 131 | 61 | 75 | 174 | 923 | 645 |
| int_map | 232 | 113 | 219 | 341 | 201 | 312 | 2,403 | 4,546 |
| matmul | 156 | 159 | 143 | 155 | 252 | 228 | 19,865 | 25,940 |
| **mean, Ichor = 1** | **1.00** | **1.06** | **1.14** | **1.17** | **1.16** | **1.49** | **27** | **49** |

Array bounds and integer overflow are checked in every Ichor build. Zig is built with `ReleaseFast`,
which removes its checks; Rust keeps bounds checks and wraps on overflow; C and C++ check neither.

The largest differences come from libraries. Ichor and Rust hash maps with SipHash, which resists
crafted input, while Zig uses a faster hash and the C programs a table written for the task.
binary_trees mostly measures the allocator.

Reading 100 million lines from standard input and grouping them by station, one thread, a line at a
time: Zig 2.6 s, C 3.8 s, Go 4.1 s, Rust 5.7 s, C++ 6.0 s, Ichor 6.9 s, Python 44.9 s, Perl 47.4 s.

Measured on 2026-12-26 on an Intel Core i7-1165G7 under Ubuntu 24.04. The programs are in
[`bench/`](.) and [`bench/langs/`](langs/); all versions must print the same result
before they are timed. To run them on your machine: `node bench/langs.mjs`.
<!-- BENCH:END -->

## What is here

| File | What it is |
|---|---|
| `NAME.ic`, `NAME.c` | each program in Ichor and in C |
| [`langs/`](langs/README.md) | the same programs in the other languages |
| [`expected/`](expected/README.md) | what each program must print |
| `stations.ic`, `stations.c` | the file-reading test; `stations_gen.c` makes its input |
| `run.mjs`, `langs.mjs` | the scripts that time them |
| `results.json` | the last published run, with compiler versions and flags |

Publish new numbers only when every language was timed again on one idle machine, and keep the programs that
Ichor loses.
