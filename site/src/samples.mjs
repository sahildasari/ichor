// The programs on the landing page. Outputs are not written here: site/tools/capture.mjs runs
// every one through bin/ichor and records what it printed in site/src/captured.json.
//
// `edit` is a list of [old text, new text] applied to the base program. `exit` is the status the
// run must have; capture stops if it differs.

const flask = `struct Flask { label: str, drops: u64 }

fn level(f: Flask) -> u64 { f.drops }

fn refill(inout f: Flask) { f.drops += 3 }

fn empty(own f: Flask) -> u64 { f.drops }

fn main() {
    var flask = Flask { label: "ambrosia", drops: 12 }
    refill(&flask)
    println("{flask.label}: {level(flask)} drops")
    println("poured {empty(flask)}")
}
`

const ARMS = ['Empty => 80,', 'BadDigit(c) => { println("bad digit {c}"); 8080 },', 'e: TooBig => e.limit,']
const port = `enum ParseError { Empty, BadDigit(char) }
struct TooBig { limit: u64 }

fn parse_port(s: str) -> u64 ! ParseError | TooBig {
    if s.is_empty() { raise Empty }
    var n: u64 = 0
    for c in s.chars() {
        if c < '0' || c > '9' { raise BadDigit(c) }
        n = n * 10 + u64(u32(c) - u32('0'))
    }
    if n > 65535 { raise TooBig { limit: 65535 } }
    n
}

fn main() {
    let port = parse_port("80a") catch {
${ARMS.map(a => '        ' + a + '\n').join('')}    }
    println("listening on {port}")
}
`

const scores = `fn save_score(name: str, score: u64) ! IoError uses Fs {
    Fs.append("scores.txt", "{name} {score}\\n")?
}
`
const scoresMain = scores + `
fn main() ! IoError {
    save_score("mira", 42)?
    print(Fs.read("scores.txt")?)
}
`
const scoresTest = scores + `
test "scores land in the file" {
    var fs = MemFs.new()
    with Fs = &fs {
        save_score("mira", 42)?
        assert Fs.read("scores.txt")? == "mira 42\\n"
    }
}
`

const largest = `fn largest(xs: List<i64>) -> i64 {
    var best: i64 = 0
    for x in xs {
        if x > best { best = x }
    }
    best
}

prop "largest is one of the elements" (xs: List<i64>) {
    assume(!xs.is_empty())
    assert xs.contains(largest(xs))
}
`

const fetch = `struct Down { host: str }

fn fetch(host: str, ms: u64) -> str ! Down uses Clock {
    Clock.sleep(ms)
    if host == "south" { raise Down { host: host.clone() } }
    "page from {host}"
}
`

const level = op => `fn main() {
    let level = u8.parse(Env.args()[0]) else 0
    println(${op})
}
`

export const DIAL_OPS = [
  { id: 'plus', label: 'level + 10', code: level('level + 10') },
  { id: 'wrap', label: 'level +% 10', code: level('level +% 10') },
  { id: 'sat', label: 'u8.sat(u32(level) + 10)', code: level('u8.sat(u32(level) + 10)') },
]

export const SAMPLES = {
  signature: { file: 'publish.ic', cmd: 'run', exit: 0, code: `struct Empty { title: str }

fn publish(
    title: str,
    own draft: str,
    inout log: List<str>,
) -> u64 ! IoError | Empty uses Fs, Clock {
    if draft.is_empty() { raise Empty { title: title.clone() } }
    let size = draft.len()
    Fs.write("{title}.txt", draft)?
    log.push("{title} at {Clock.now_ms()}")
    size
}

fn main() {
    var log: List<str> = List.new()
    let size = publish("notes", "ink", &log) else 0
    println("{size} bytes, {log.len()} entry")
}
` },

  own_ok: { file: 'flask.ic', cmd: 'run', exit: 0, code: flask },
  own_moved: { file: 'flask.ic', cmd: 'check', exit: 1, code: flask,
    edit: [['    println("poured {empty(flask)}")\n', '    println("poured {empty(flask)}")\n    println(flask.label)\n']] },
  own_read: { file: 'flask.ic', cmd: 'check', exit: 1, code: flask,
    edit: [['fn level(f: Flask) -> u64 { f.drops }', 'fn level(f: Flask) -> u64 { f.drops -= 1; f.drops }']] },
  own_mark: { file: 'flask.ic', cmd: 'check', exit: 1, code: flask, edit: [['refill(&flask)', 'refill(flask)']] },
  own_field: { file: 'flask.ic', cmd: 'check', exit: 1, code: flask,
    edit: [['fn level(f: Flask) -> u64 { f.drops }', 'fn level(f: Flask) -> str { f.label }']] },

  // err_XYZ: which of the three catch arms are still there
  ...Object.fromEntries([7, 6, 5, 4, 3, 2, 1, 0].map(bits => {
    const on = ARMS.map((_, i) => (bits >> (2 - i)) & 1)
    return ['err_' + on.join(''), { file: 'port.ic', cmd: bits === 7 ? 'run' : 'check', exit: bits === 7 ? 0 : 1, code: port,
      edit: ARMS.flatMap((a, i) => on[i] ? [] : [['        ' + a + '\n', '']]) }]
  })),

  cap_test: { file: 'scores.ic', cmd: 'test', exit: 0, code: scoresTest },
  cap_main: { file: 'scores.ic', cmd: 'run', exit: 0, code: scoresMain },
  cap_nouses: { file: 'scores.ic', cmd: 'check', exit: 1, code: scoresMain, edit: [[' uses Fs {', ' {']] },
  cap_nowith: { file: 'scores.ic', cmd: 'test', exit: 1, code: scoresTest,
    edit: [['    var fs = MemFs.new()\n    with Fs = &fs {\n        save_score("mira", 42)?\n        assert Fs.read("scores.txt")? == "mira 42\\n"\n    }\n',
      '    save_score("mira", 42)?\n    assert Fs.read("scores.txt")? == "mira 42\\n"\n']] },

  prop_bug: { file: 'largest.ic', cmd: 'test', args: '--seed 146', exit: 1, code: largest },
  prop_fixed: { file: 'largest.ic', cmd: 'test', args: '--seed 146', exit: 0, code: largest,
    edit: [['    var best: i64 = 0\n', '    var best = xs[0]\n']] },

  task_gather: { file: 'fetch.ic', cmd: 'run', exit: 0, code: fetch + `
fn main() {
    let (a, b, c) = gather {
        fetch("north", 90),
        fetch("east", 40),
        fetch("west", 60),
    } else { ("", "", "") }
    println([a, b, c])
}
` },
  task_fail: { file: 'fetch.ic', cmd: 'run', exit: 0, code: fetch + `
fn main() {
    let (a, b, c) = gather {
        fetch("north", 90),
        fetch("south", 40),
        fetch("west", 60),
    } catch {
        e: Down => { println("{e.host} is down"); return }
    }
    println([a, b, c])
}
` },
  task_first: { file: 'fetch.ic', cmd: 'run', exit: 0, code: fetch + `
fn main() {
    let page = first {
        fetch("north", 90) else "",
        fetch("east", 40) else "",
        fetch("west", 60) else "",
    }
    println(page)
}
` },
  task_mutate: { file: 'fetch.ic', cmd: 'check', exit: 1, code: fetch + `
fn main() {
    var pages = 0
    group {
        spawn { fetch("north", 90) else ""; pages += 1 }
        spawn { fetch("east", 40) else ""; pages += 1 }
    }
    println(pages)
}
` },

  c_out: { file: 'total.ic', cmd: 'emit-c', exit: 0, function: 'total', code: `fn total(xs: List<u32>) -> u32 {
    var sum: u32 = 0
    for x in xs { sum += x }
    sum
}

fn main() {
    println(total([3, 4, 5]))
}
` },
  hello: { file: 'hello.ic', cmd: 'run', exit: 0, code: `fn main() {
    let gods = ["Athena", "Hermes", "Apollo"]
    for g in gods {
        println("ichor runs in {g}")
    }
}
` },
}

export function source(sample) {
  let code = sample.code
  for (const [from, to] of sample.edit ?? []) {
    if (code.split(from).length !== 2) throw new Error(`edit does not match exactly once in ${sample.file}: ${from}`)
    code = code.replace(from, () => to)
  }
  return code
}
