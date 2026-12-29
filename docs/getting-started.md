# Getting started

From nothing to a small tested program.

## Install

You need Node 26 or newer and gcc. Ichor is developed and tested on x86-64 Linux with gcc 13;
other systems are untested. The compiler has no other dependencies and runs from a checkout.

On Ubuntu, Debian, Zorin OS or Linux Mint this installs everything. Skip step 1 or 2 if you have those already.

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
ichor --version
```

If you use zsh, write `~/.zshrc` in place of `~/.bashrc`.

## A first program

Save this as `hello.ic`:

```ichor
fn main() {
    let name = "world"
    println("Hello, {name}!")    // Hello, world!
}
```

```sh
ichor run hello.ic
```

The first run takes longer because the C runtime is compiled too; later runs reuse it. While
you are editing, `ichor check hello.ic` reports errors without building anything.

## Something useful

This program adds up a list of expenses. Its signatures say what it takes, what it returns and
what can go wrong.

```ichor
struct BadLine { line: u64, text: str } deriving Show

// Each line is `what: amount`. Blank lines are skipped.
fn total(text: str) -> i64 ! BadLine {
    var sum = 0
    for (i, line) in text.lines().enumerate() {
        if line.trim().is_empty() { continue }
        let parts = line.split(":")
        if parts.len() != 2 { raise BadLine { line: i + 1, text: line.clone() } }
        sum += i64.parse(parts[1].trim()) else raise BadLine { line: i + 1, text: line.clone() }
    }
    sum
}

fn main() {
    println(total("tea: 4\nbread: 3\n\nrent: 600") else 0)    // 607
    match try total("tea: 4\nbread") {
        Ok(n) => println(n),
        Err(e) => println("line {e.line} is not an expense: {e.text}"),    // line 2 is not an expense: bread
    }
}

test "adds the amounts" {
    assert total("tea: 4\nbread: 3")? == 7
}

test "a malformed line is reported" {
    let r = try total("tea: four")
    assert r.is_err()
}
```

- `! BadLine` is part of the type: a caller has to handle the error or pass it on with `?`.
- `else` supplies a fallback, or raises an error of your own.
- Nothing is freed by hand and there is no garbage collector: a value is destroyed when its
  owner goes out of scope.

Save it as `expenses.ic`, then run the program and its tests:

```sh
ichor run expenses.ic
ichor test expenses.ic
```

## Build it for real

```sh
ichor build expenses.ic -o expenses --release
./expenses
```

Without `--release` the build is quick and the program slow. Overflow and bounds checks stay on
in both.

## Colours and errors in your editor

The VS Code extension in [`editors/`](../editors/README.md) gives syntax highlighting and
starts `ichor lsp`, the language server: errors as you type with quick fixes, hover for types and
signatures, go to definition and completion. There are also syntax files for Vim.

## Where to go next

- [Learn Ichor](learn.md) is a course of twelve short lessons with exercises. Start here if you are new
  to compiled languages.
- The [tour](tour.md) shows the whole language in order.
- [Recipes](recipes.md) has short programs for everyday jobs.
- [Ownership](ownership.md) explains the rules that will reject your code first.
- When the compiler reports a code such as `E0401`, run `ichor explain E0401`.
- For a misspelled name, `ichor fix FILE` shows the correction, and `ichor fix FILE --write` makes it.
