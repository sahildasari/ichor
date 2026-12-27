# Examples

Longer programs. The output of most, or of their tests, is in [`expected/`](expected/), and the test suite checks it.

| Program | Subject |
|---|---|
| [hello.ic](hello.ic) | first program |
| [word_freq.ic](word_freq.ic) | maps, strings, a file system capability |
| [ledger.ic](ledger.ic) | parameter modes and ownership |
| [json.ic](json.ic) | a parser with error sets |
| [config.ic](config.ic) | layered configuration with two capabilities |
| [newest.ic](newest.ic) | a web API, tested without a network |
| [rate_limiter.ic](rate_limiter.ic) | a clock that tests control |
| [inventory.ic](inventory.ic) | traits and generics |
| [priority_queue.ic](priority_queue.ic) | a generic heap with property tests |
| [stack_vm.ic](stack_vm.ic) | an assembler and interpreter |
| [adventure.ic](adventure.ic) | enums and pattern matching |
| [parallel_wc.ic](parallel_wc.ic) | tasks and channels |
| [matrix/](matrix/) | a program split into modules |

```sh
bin/ichor run examples/hello.ic
bin/ichor test examples/word_freq.ic
```

[hunt/](hunt/) is a complete tool: it searches a directory for a regular expression, like grep.

```sh
bin/ichor build examples/hunt/main.ic -o hunt --release
./hunt -t ic 'fn \w+_file' examples
```

It has its own matcher, whose running time grows linearly with the length of the text for every
pattern. Letters outside ASCII are matched, but are not counted as word characters or folded by `-i`.
Compared with GNU grep 3.11 on this repository's files (17 patterns, 8 option sets), it printed the
same lines in all 136 cases once lines with non-ASCII characters were left out. It is slower than grep:
1.3 times for a rare fixed word and 4 to 6.5 times in the other searches timed, on 600 MB of files.
