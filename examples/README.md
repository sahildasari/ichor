# Examples

Longer programs. The output of each is in [`expected/`](expected/), and the test suite checks it.

| Program | Subject |
|---|---|
| [hello.ic](hello.ic) | first program |
| [word_freq.ic](word_freq.ic) | maps, strings, a file system capability |
| [ledger.ic](ledger.ic) | parameter modes and ownership |
| [json.ic](json.ic) | a parser with error sets |
| [config.ic](config.ic) | layered configuration with two capabilities |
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
