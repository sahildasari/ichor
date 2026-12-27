// Sessions of `ichor replay --step` for tests/cli/cases.mjs, as they look in a terminal. Checked by hand against the programs.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** A session with each command after its `> `: what is typed, and what is printed. */
export const session = (text) => ({
  stdin: [...text.matchAll(/^> (.*\n)/gm)].map((m) => m[1]).join(""),
  stdout: text.replace(/^> .*\n/gm, "> "),
});

const read = (path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const file = (name) => read(`../run/stepping/${name}`);

/** Every command, on the program in docs/recipes.md. */
export const SHOP_COMMANDS = `step 29, cheapest, called from main at shop.ic:24
  13 |         let each = item.price / item.pack
  item = Item { name: "rice", price: 450, pack: 0 }
  best = 15
  items = [Item { name: "tea", price: 300, pack: 20 }, Item { name: "rice", .. }, ..] (3)
> up
step 29, main
  24 |     println("cheapest: {cheapest(items)}")
  items = [Item { name: "tea", price: 300, pack: 20 }, Item { name: "rice", .. }, ..] (3)
> up
main has no caller
> down
step 29, cheapest, called from main at shop.ic:24
  13 |         let each = item.price / item.pack
  item = Item { name: "rice", price: 450, pack: 0 }
  best = 15
  items = [Item { name: "tea", price: 300, pack: 20 }, Item { name: "rice", .. }, ..] (3)
> down
cheapest is the function that this step is in
> back
step 28, cheapest, called from main at shop.ic:24
  12 |     for item in items {
  best = 15
  items = [Item { name: "tea", price: 300, pack: 20 }, Item { name: "rice", .. }, ..] (3)
> back in
step 27, cheapest, called from main at shop.ic:24
  14 |         if each < best { best = each }
  each = 15
  item = Item { name: "tea", price: 300, pack: 20 }
  best = 1000000
  items = [Item { name: "tea", price: 300, pack: 20 }, Item { name: "rice", .. }, ..] (3)
> b
step 26, cheapest, called from main at shop.ic:24
  14 |         if each < best { best = each }
  each = 15
  item = Item { name: "tea", price: 300, pack: 20 }
  best = 1000000
  items = [Item { name: "tea", price: 300, pack: 20 }, Item { name: "rice", .. }, ..] (3)
> go 1
step 1, main
  20 |     var items: List<Item> = []
> b
this is the first step
> bi
this is the first step
> go
\`go\` needs a step from 1 to 29
> go 0
\`go\` needs a step from 1 to 29
> go 30
\`go\` needs a step from 1 to 29
> go x
\`go\` needs a step from 1 to 29
> go 9
step 9, main
  22 |         items.push(parse(line))
  line = "rice 450 1O"
  items = [Item { name: "tea", price: 300, pack: 20 }]
> next in
step 10, parse, called from main at shop.ic:22
   4 |     let parts = line.split(" ")
  line = "rice 450 1O"
> next
step 11, parse, called from main at shop.ic:22
   5 |     let price = i64.parse(parts[1]) catch { _ => 0 }
  parts = ["rice", "450", "1O"]
  line = "rice 450 1O"
> next  in
step 12, parse, called from main at shop.ic:22
   6 |     let pack = i64.parse(parts[2]) catch { _ => 0 }
  price = 450
  parts = ["rice", "450", "1O"]
  line = "rice 450 1O"
> n
step 13, parse, called from main at shop.ic:22
   6 |     let pack = i64.parse(parts[2]) catch { _ => 0 }
  price = 450
  parts = ["rice", "450", "1O"]
  line = "rice 450 1O"
> where
  parse at shop.ic:6
  main at shop.ic:22
> up
step 13, main
  22 |         items.push(parse(line))
  line = "rice 450 1O"
  items = [Item { name: "tea", price: 300, pack: 20 }]
> n
step 15, main
  21 |     while let Some(line) = Console.read_line() {
  items = [Item { name: "tea", price: 300, pack: 20 }, Item { name: "rice", .. }]
> go 29
step 29, cheapest, called from main at shop.ic:24
  13 |         let each = item.price / item.pack
  item = Item { name: "rice", price: 450, pack: 0 }
  best = 15
  items = [Item { name: "tea", price: 300, pack: 20 }, Item { name: "rice", .. }, ..] (3)
> n
this is the last step
> ni
this is the last step
> show
step 29, cheapest, called from main at shop.ic:24
  13 |         let each = item.price / item.pack
  item = Item { name: "rice", price: 450, pack: 0 }
  best = 15
  items = [Item { name: "tea", price: 300, pack: 20 }, Item { name: "rice", .. }, ..] (3)
> show parts
there is no variable \`parts\` here
> show )
\`show\` needs a variable, or a part of one: x, p.name, xs[3], m["key"]
> last
\`last\` needs a variable, or a part of one: x, p.name, xs[3], m["key"]
> last parts
there is no variable \`parts\` here
> last items[7]
there is no such element: the length is 3
> last items.x
there is no field \`x\`
> foo
there is no command \`foo\`; \`help\` lists them
> back out
there is no command \`back out\`; \`help\` lists them
> task
the program has no tasks
> help
  back, next          the step before or after in this function
  back in, next in    the step before or after in any function
  up, down            show the variables of the caller, or of the function it called
  go N                go to step N
  last PLACE          go back to the step that last changed a value
  show PLACE          print a value in full: x, p.name, xs[3], m["key"]
  where               list the calls that led here
  output              print what the program had printed by now
  task, task N        list the tasks, or go to one of them
  quit                end
Short: b n bi ni u d g l s w o t q. An empty line repeats the last command.
> 
  back, next          the step before or after in this function
  back in, next in    the step before or after in any function
  up, down            show the variables of the caller, or of the function it called
  go N                go to step N
  last PLACE          go back to the step that last changed a value
  show PLACE          print a value in full: x, p.name, xs[3], m["key"]
  where               list the calls that led here
  output              print what the program had printed by now
  task, task N        list the tasks, or go to one of them
  quit                end
Short: b n bi ni u d g l s w o t q. An empty line repeats the last command.
> quit
`;

/** Moved values, `defer`, blocks in expressions, `inout`, closures, and what the library is working on. */
export const RULES = file("rules.ic");
export const RULES_OUT = file("rules.out");
export const RULES_SESSION = session(`step 181, main
 117 |     println(word2)
  word2 = "againagain012"
  shapes = [Dot, Round(3), Named { name: "tritriangle", sides: [3, 4, 5, ..] (4) }]
  adder = <function>
  word = <moved>
  total = 6
  keys = {Key { id: 0, tag: "t0" }: "v12", Key { id: 1, tag: "t1" }: "v13", ..} (11)
  m = {"a": [1, 2, 1, 2], "b": [1, 2]}
  xs = ["zerozero", "twotwo", "threethree"]
> go 15
step 15, moved, called from main at rules.ic:61
  28 |     println(t)
  t = "keptkept"
  s = <moved>
  flag = true
> show s
\`s\` was moved
> go 28
step 28, deferred, called from main at rules.ic:63
  36 |     println("leaving")
  second = <moved>
  first = "firstfirst"
> b
step 26, deferred, called from main at rules.ic:63
  35 |     eat(second)
  second = "secondsecond"
  first = "firstfirst"
> b
step 25, deferred, called from main at rules.ic:63
  34 |     let second = "second".repeat(2)
  first = "firstfirst"
> u
step 25, main
  63 |     deferred()
> go 44
step 44, closure in sorted, called from sorted at rules.ic:53
  55 |         order
  order = Greater
  b = "zerozero"
  a = "twotwo"
> w
  closure in sorted at rules.ic:55
  sorted at rules.ic:53
  main at rules.ic:68
> u
step 44, sorted, called from main at rules.ic:68
  53 |     xs.sort_by((a, b) => {
  xs = <in use>
> show xs
<in use>
> u
step 44, main
  68 |     sorted(&xs)
  xs = <in use>
> go 52
step 52, closure in main, called from main at rules.ic:73
  75 |             v.push(2)
  v = [1]
> u
step 52, main
  73 |         m.update(w, [], v => {
  w = "a"
  m = <in use>
  xs = ["zerozero", "twotwo", "threethree"]
> show m["a"]
<in use>
> go 34
step 34, twice, called from inner at rules.ic:40
  43 | fn twice(n: i64) -> i64 { n * 2 }
  n = 4
> u
step 34, inner, called from main at rules.ic:64
  40 |     { let y = "gone".repeat(2); i64.wrap(y.len()) } + twice(n)
  n = 4
> go 66
step 66, Key.hash, called from main at rules.ic:81
   8 |     fn hash(self, inout h: Hasher) { self.id.hash(&h) }
  h = <hasher>
  self = Key { id: 0, tag: "t0" }
> u
step 66, main
  81 |     for i in 0..20 { keys[Key { id: i % 12, tag: "t{i}" }] = "v{i}" }
  i = 0
  keys = <in use>
  m = {"a": [1, 2, 1, 2], "b": [1, 2]}
  xs = ["zerozero", "twotwo", "threethree"]
> go 38
step 38, second, called from first at rules.ic:50
  49 | fn second(inout xs: List<str>) { third(&xs) }
  xs = ["oneone", "twotwo"]
> w
  second at rules.ic:49
  first at rules.ic:50
  main at rules.ic:67
> u
step 38, first, called from main at rules.ic:67
  50 | fn first(inout xs: List<str>) { second(&xs) }
  xs = ["oneone", "twotwo"]
> go 40
step 40, third, called from second at rules.ic:49
  47 |     xs[0] = "zero".repeat(2)
  xs = ["oneone", "twotwo", "threethree"]
> u
step 40, second, called from first at rules.ic:50
  49 | fn second(inout xs: List<str>) { third(&xs) }
  xs = ["oneone", "twotwo", "threethree"]
> go 6
step 6, early, called from main at rules.ic:60
  16 |     let a = "early".repeat(3)
  n = 0
> b
step 1, main
  60 |     println(early(1) + early(0))
> go 141
step 141, closure in main, called from main at rules.ic:87
  89 |         total + i64.wrap(word.len())
  x = 1
  word = "wordword"
  total = 1
> u
step 141, main
  87 |     [1, 2, 3].map(x => {
  word = "wordword"
  total = 1
  keys = {Key { id: 0, tag: "t0" }: "v12", Key { id: 1, tag: "t1" }: "v13", ..} (11)
  m = {"a": [1, 2, 1, 2], "b": [1, 2]}
  xs = ["zerozero", "twotwo", "threethree"]
> go 98
step 98, main
  81 |     for i in 0..20 { keys[Key { id: i % 12, tag: "t{i}" }] = "v{i}" }
  i = 11
  keys = {Key { id: 0, tag: "t0" }: "v0", Key { id: 1, tag: "t1" }: "v1", ..} (11)
  m = {"a": [1, 2, 1, 2], "b": [1, 2]}
  xs = ["zerozero", "twotwo", "threethree"]
> show shapes
there is no variable \`shapes\` here
> q
`);

export const PLACES = `struct Point { x: f64, y: f64 }
enum Tree { Leaf, Node { left: Box<Tree>, value: i64 }, Pair(i64, str) }
struct Loud { n: i64 }
impl Show for Loud { fn show(self) -> str { panic("never called") } }

fn main() {
    let point = Point { x: 0.5, y: -2.0 }
    let points = [Point { x: 1.0, y: 2.0 }]
    let tree = Node { left: Box.new(Pair(7, "seven")), value: 3 }
    let pair = (1, "two")
    let text = "tab\\t\\"quote\\" \\{brace\\} äö"
    let long = "0123456789".repeat(20)
    let some = Some(Some('\\''))
    let none: Option<i64> = None
    let loud = Loud { n: 1 }
    var by_char: Map<char, u8> = Map.new()
    by_char['a'] = 200
    by_char['\\n'] = 1
    var by_text: Map<str, List<bool>> = Map.new()
    by_text["a \\"b\\""] = [true, false]
    by_text["ä"] = []
    var by_bool: Map<bool, i32> = Map.new()
    by_bool[false] = -5
    var by_int: Map<i64, str> = Map.new()
    by_int[-3] = "minus three"
    let big: u64 = 18446744073709551615
    let unit = ()
    println("done")
}
`;
export const PLACES_SESSION = session(`step 22, main
  28 |     println("done")
  unit = ()
  big = 18446744073709551615
  by_int = {-3: "minus three"}
  by_bool = {false: -5}
  by_text = {"a \\"b\\"": [true, false], "ä": []}
  by_char = {'a': 200, '\\n': 1}
  loud = Loud { n: 1 }
  none = None
  some = Some(Some('\\''))
  long = "012345678901234567890123456789012345678901234567890123456789.."
  text = "tab\\t\\"quote\\" {brace} äö"
  pair = (1, "two")
  tree = Node { left: Pair(7, "seven"), value: 3 }
  points = [Point { x: 1.0, y: 2.0 }]
  point = Point { x: 0.5, y: -2.0 }
> show point
Point { x: 0.5, y: -2.0 }
> show point.y
-2.0
> show points[0].x
1.0
> show points[-1]
there is no such element: the length is 1
> show points.x
there is no field \`x\`
> show point.z
there is no field \`z\`
> show point[0]
only a list or a map has elements
> show tree
Node { left: Pair(7, "seven"), value: 3 }
> show tree.left.1
"seven"
> show tree.right
there is no field \`right\`
> show none.0
there is no field \`0\`
> show pair.1
"two"
> show pair.2
there is no field \`2\`
> show text
"tab\\t\\"quote\\" {brace} äö"
> show long
"01234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789"
> show some.0
Some('\\'')
> show loud
Loud { n: 1 }
> show by_char['a']
200
> show by_char['\\n']
1
> show by_char['b']
there is no such key
> show by_char
{'a': 200, '\\n': 1}
> show by_text["a \\"b\\""][1]
false
> show by_text["\\u{e4}"]
[]
> show by_text["x"]
there is no such key
> show by_text[1]
there is no such key
> show by_bool[false]
-5
> show by_int[-3]
"minus three"
> show by_int["a"]
there is no such key
> show big
18446744073709551615
> show unit.x
there is no field \`x\`
> show nope
there is no variable \`nope\` here
> show 1 + 1
\`show\` needs a variable, or a part of one: x, p.name, xs[3], m["key"]
> show point.
\`show\` needs a variable, or a part of one: x, p.name, xs[3], m["key"]
> quit
`);

/** Sessions that use `last`: one program for what it has to tell apart, and three with a mistake far from where they stop. */
export const LAST_CASES = ["last", "bank", "grid", "game"].map((name) => {
  const source = read(name === "last" ? "../run/stepping/last.ic" : `../panic/stepping/${name}.ic`);
  const message = /^\/\/! panic: (.*)/.exec(source)?.[1];
  const status = message === undefined ? 0 : 70;
  const stderr = message === undefined ? "" : new RegExp(`^panic: .*${message}\\n {2}at ${name}\\.ic:\\d+\\n$`);
  return {
    name: `step_last_${name}`, args: ["run", `${name}.ic`, "--record", "r.rec"], status, stderr,
    files: { [`${name}.ic`]: source },
    then: [{ args: ["replay", `${name}.ic`, "r.rec", "--step"], status: 0, ...session(read(`sessions/${name}.txt`)), stderr }],
  };
});

/** In docs/cli.md the program and the start of its session; here every command that has to do with tasks. */
export const SHARE_COMMANDS = `task 1, step 10, share, called from task in main at share.ic:21
   5 |         let each = order.boxes / order.people
  order = Order { item: "salt", boxes: 5, people: 0 }
  shares = <channel>
  orders = <channel>
> t
  main: 24 steps, in main at share.ic:23
* task 1: 10 steps, in share at share.ic:5, where the run ends; started in main at share.ic:21
> n
this is the last step
> go 11
\`go\` needs a step from 1 to 10 in task 1
> t 2
\`task\` needs a number from 0 to 1; \`task\` alone lists them
> t x
\`task\` needs a number from 0 to 1; \`task\` alone lists them
> go 1
task 1, step 1, task in main, started in main at share.ic:21
  21 |         spawn share(orders, shares)
  shares = <channel>
  orders = <channel>
> back
this is the first step
> last orders
\`orders\` has not changed since the task was started in main at share.ic:21
> task main
main, step 24, read, called from main at share.ic:23
  14 |     Order { item: parts[0].clone(), boxes: boxes, people: people }
  people = 0
  boxes = 5
  parts = ["salt", "5", "O"]
  line = "salt 5 O"
> ni
after step 24 the recording says nothing more of main
> go 25
\`go\` needs a step from 1 to 24 in main
> up
main, step 24, main
  23 |             orders.send(read(line)) else {}
  line = "salt 5 O"
  shares = <channel>
  orders = <channel>
> n
after step 24 the recording says nothing more of main
> go 10
main, step 10, main
  24 |             println("{line}: {shares.recv() else 0} each")
  line = "tea 12 4"
  shares = <channel>
  orders = <channel>
> output
> next
main, step 11, main
  22 |         for line in ["tea 12 4", "rice 9 3", "salt 5 O"] {
  shares = <channel>
  orders = <channel>
> output
tea 12 4: 3 each
> task 1
task 1, step 1, task in main, started in main at share.ic:21
  21 |         spawn share(orders, shares)
  shares = <channel>
  orders = <channel>
> task 0
main, step 11, main
  22 |         for line in ["tea 12 4", "rice 9 3", "salt 5 O"] {
  shares = <channel>
  orders = <channel>
> t
* main: 24 steps, in main at share.ic:23
  task 1: 10 steps, in share at share.ic:5, where the run ends; started in main at share.ic:21
> q
`;

/** Tasks in tasks, more of them than are listed, and one that failed. */
export const HALVES = `struct Odd { n: i64 } deriving Show

fn half(n: i64) -> i64 ! Odd {
    if n % 2 == 1 { raise Odd { n: n } }
    n / 2
}

fn both(n: i64) -> i64 ! Odd {
    let (a, b) = gather { half(n), half(n * 2) }?
    a + b
}

fn main() ! Odd {
    var total = 0
    for i in 0..9 { total += both(i * 2)? }
    let (c, d) = gather { both(4), both(7) }?
    println(total + c + d)
}
`;
