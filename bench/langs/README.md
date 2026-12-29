# Benchmarks in other languages

Each file does the same work as `NAME.ic` in the [folder above](../README.md), with the containers its language comes with.

The ending tells the language: `.cpp` C++, `.go` Go, `.java` Java, `.mjs` JavaScript, `.pl` Perl, `.py` Python, `.rb` Ruby,
`.rs` Rust, `.zig` Zig. The C versions are one folder up. Not every program exists in every language.

```sh
node bench/langs.mjs --only rust,go --bench sieve
```
