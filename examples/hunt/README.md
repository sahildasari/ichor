# hunt

A complete command line tool: it searches the files in a folder for a regular expression, like `grep`.

```sh
bin/ichor run examples/hunt/main.ic -- -t ic 'fn \w+' examples
bin/ichor test examples/hunt
bin/ichor audit examples/hunt/main.ic    # what the program can reach
```

| File | What it does |
|---|---|
| `main.ic` | start here: puts the parts together, and tests the whole tool |
| `options.ic` | reads the command line |
| `search.ic` | walks the folders and prints what it finds |
| `pattern.ic` | the regular expressions |

[All examples](../README.md)
