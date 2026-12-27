// `ichor replay FILE REC --step` (SPEC.md §13, design/step-back.md): a session that moves through a recorded run, backward too.
//
// A replay does the same things every time, so to show a step the program runs again from the start and stops there. Each command
// is one such run, and nothing is kept between them but the number of the step. What the program is asked with
// ICHOR_STEP and how it answers on file descriptor 3 is described in runtime/ic_step.c.

import { spawnSync } from "node:child_process";
import { parentPort } from "node:worker_threads";
import { readLine } from "./input.ts";

export interface Session {
  /** the command that runs the program: built for steps, with the recording in `env` */
  command: [string, string[]];
  env: Record<string, string>;
  /** the text of each source file, by the path that the program names */
  sources: Map<string, string>;
  out: (text: string) => void;
  err: (text: string) => void;
}

const HELP = `  back, next          the step before or after in this function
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
`;

/** `last` looks at so many steps first, then at so many. */
const NEAR = [1000, 100_000, 10_000_000];

const SHORT: Record<string, string> = {
  b: "back", n: "next", bi: "back in", ni: "next in", u: "up", d: "down", g: "go", l: "last", s: "show", w: "where", o: "output", t: "task", q: "quit", h: "help", "?": "help",
};

/** What the first run says of a task. */
interface Task {
  number: number;
  /** so many steps of it happen in every replay */
  steps: number;
  /** ended: it had ended; ends: it ended the program; runs: neither, or nobody can tell */
  state: "ended" | "ends" | "runs";
  /** where it was at its last event */
  name: string;
  at: string;
  /** the function that started it, and where */
  by: string;
  byAt: string;
}

/** Where the session is, as the program said when it stopped there. */
interface Stop {
  task: number;
  step: number;
  /** 0 is the function that the step is in, 1 its caller, .. */
  frame: number;
  /** the step before this one in the function shown, or the one that called it; 0 at the first */
  before: number;
  /** callers of the innermost function */
  depth: number;
  /** the steps that had begun when this function was called */
  born: number;
  /** where the variables here are, by name */
  slots: Map<string, number>;
  name: string;
  at: string;
  caller: string;
  calledAt: string;
  body: string;
}

type Answer = { kind: "stop"; stop: Stop } | { kind: "end" | "interrupted"; task: number; step: number; tasks: Task[] } | { kind: "last"; step: number; what: string; why: string } | { kind: "none" };

export function stepThrough(s: Session): number {
  const [exe, args] = s.command;
  // Ctrl-C reaches the program as well, which says how far it got; it ends the session only if none is running
  const running = new Int32Array(new SharedArrayBuffer(4));
  parentPort?.postMessage({ programRuns: running });

  const run = (what: string, more: { place?: string; output?: boolean } = {}): Answer & { status: number | null; signal: string | null } => {
    Atomics.store(running, 0, 1);
    const print = more.output === true ? "inherit" : "ignore";
    const r = spawnSync(exe, args, {
      stdio: ["ignore", print, print, "pipe"],
      env: { ...process.env, ...s.env, ICHOR_STEP: what, ICHOR_PLACE: more.place ?? "" },
      encoding: "utf8",
      maxBuffer: 1 << 28,
    });
    Atomics.store(running, 0, 0);
    return { ...parseAnswer(String(r.output?.[3] ?? ""), what), status: r.status, signal: r.signal };
  };

  const first = run("end", { output: true });
  if ((first.kind !== "end" && first.kind !== "interrupted") || first.step === 0) {
    if (first.signal !== null) s.err(`error: the program was terminated by ${first.signal}\n`);
    else if (first.kind === "end") s.out("the program ended without a step\n");
    return first.status ?? 1;
  }
  const tasks = first.tasks;
  const many = tasks.length > 1;
  const ender = first.task;
  let here: Stop;
  /** where the session last was in each task */
  const places = new Map<number, Stop>();

  const header = (p: Stop): string => {
    const line = /^(.*):(\d+)$/.exec(p.at);
    const text = line === null ? undefined : s.sources.get(line[1]!)?.split("\n")[Number(line[2]) - 1];
    const { by, byAt } = tasks[p.task]!;
    const called = p.caller !== "" ? `, called from ${p.caller} at ${p.calledAt}` : by !== "" ? `, started in ${by} at ${byAt}` : "";
    return `${many ? `${taskName(p.task)}, ` : ""}step ${p.step}, ${p.name}${called}\n${text === undefined ? `  ${p.at}` : `${line![2]!.padStart(4)} | ${text.trimEnd()}`}\n`;
  };

  /** Goes where the answer says, or tells why not. */
  const move = (a: Answer): boolean => {
    if (a.kind === "stop" && a.stop.task !== ender && a.stop.step > tasks[a.stop.task]!.steps) s.out(noFurther(a.stop.task));
    else if (a.kind === "stop") {
      here = a.stop;
      places.set(here.task, here);
      s.out(header(here) + here.body);
      return true;
    } else if (a.kind === "interrupted" && a.step > 0 && (a.task === ender || a.step <= (tasks[a.task]?.steps ?? 0))) return move(run(`show ${a.task} ${a.step} 0`));
    else if (a.kind === "interrupted") s.out("interrupted\n");
    else if (a.kind === "end" && here !== undefined && here.task !== ender) s.out(noFurther(here.task));
    else if (a.kind === "end") s.out(`the program ends first, at step ${a.step}\n`);
    else s.err("error: the program did not get to that step\n");
    return false;
  };

  const noFurther = (task: number): string => {
    const t = tasks[task]!;
    return t.state === "ended" ? `${taskName(task)} ends first, at step ${t.steps}\n` : `after step ${t.steps} the recording says nothing more of ${taskName(task)}\n`;
  };

  if (!move(run(`show ${ender} ${first.step} 0`))) return 1;
  let previous = "";
  for (;;) {
    s.out("> ");
    const line = readLine();
    if (line === null) {
      s.out("\n");
      return 0;
    }
    const typed = line.trim().replace(/\s+(?=in$)/, " ") || previous;
    previous = typed;
    const [, word = "", rest = ""] = /^(\S*)\s*(.*)$/.exec(typed)!;
    const command = Object.hasOwn(SHORT, word) ? SHORT[word]! : word;
    here = here!;
    const { task, step, frame } = here;
    const last = tasks[task]!.steps;
    const at = `${task} ${step}`;
    switch (rest === "" || command === "go" || command === "show" || command === "last" || command === "task" ? command : `${command} ${rest}`) {
      case "":
        break;
      case "back":
      case "back in": {
        const to = command === "back" && rest === "" ? here.before : step - 1;
        if (to < 1) s.out("this is the first step\n");
        else move(run(`show ${task} ${to} 0`));
        break;
      }
      case "next":
      case "next in":
        if (step >= last) s.out(task === ender ? "this is the last step\n" : noFurther(task));
        else move(run(command === "next" && rest === "" ? `next ${at} ${frame}` : `show ${task} ${step + 1} 0`));
        break;
      case "up":
        if (frame >= here.depth) s.out(`${here.name} has no caller\n`);
        else move(run(`show ${at} ${frame + 1}`));
        break;
      case "down":
        if (frame === 0) s.out(`${here.name} is the function that this step is in\n`);
        else move(run(`show ${at} ${frame - 1}`));
        break;
      case "go":
        if (!/^\d{1,15}$/.test(rest) || Number(rest) < 1 || Number(rest) > last) s.out(`\`go\` needs a step from 1 to ${last}${many ? ` in ${taskName(task)}` : ""}\n`);
        else move(run(`show ${task} ${Number(rest)} 0`));
        break;
      case "show": {
        if (rest === "") {
          s.out(header(here) + here.body);
          break;
        }
        const place = parsePlace(rest);
        if (place === null) {
          s.out("`show` needs a variable, or a part of one: x, p.name, xs[3], m[\"key\"]\n");
          break;
        }
        const a = run(`show ${at} ${frame}`, { place });
        s.out(a.kind === "stop" ? a.stop.body : "interrupted\n");
        break;
      }
      case "last": {
        const place = parsePlace(rest);
        if (place === null) {
          s.out("`last` needs a variable, or a part of one: x, p.name, xs[3], m[\"key\"]\n");
          break;
        }
        const variable = place.split("\n")[0]!;
        const slot = here.slots.get(variable);
        if (slot === undefined) {
          s.out(`there is no variable \`${variable}\` here\n`);
          break;
        }
        // comparing at every step can take much longer than running, so first only the steps just before this one
        const look = (from: number): Answer => run(`last ${at} ${frame} ${here.depth - frame} ${here.born} ${from} ${slot}`, { place });
        let a: Answer = { kind: "last", step: 0, what: "", why: "" };
        const started = performance.now();
        let said = false;
        for (const near of [...NEAR.filter((n) => step - n > here.born), step]) {
          if (!said && performance.now() - started > 2000) {
            said = true;
            s.out("not in the steps just before this one; looking further back, Ctrl-C stops that\n");
          }
          a = look(step - near);
          if (a.kind !== "last" || a.step !== 0 || a.what === "busy" || a.what === "deep") break;
        }
        if (a.kind !== "last") s.out(a.kind === "interrupted" ? "interrupted\n" : "error: the program did not get to that step\n");
        else if (a.what === "busy") s.out(`\`${rest}\` is in use here; go to a step before or after this call\n`);
        else if (a.what === "deep") s.out(`\`${rest}\` is nested too deeply to compare\n`);
        else if (a.step === 0 && a.what === "gone") s.out(a.why);
        else if (a.step === 0) s.out(`\`${rest}\` has not changed since ${task !== 0 && here.caller === "" ? `the task was started in ${tasks[task]!.by} at ${tasks[task]!.byAt}` : `${here.name} was called${here.caller === "" ? "" : `, by ${here.caller} at ${here.calledAt}`}`}\n`);
        else {
          const of = here.name;
          const did = { got: "got its value", changed: "changed", moved: "was moved", gone: "went away" }[a.what];
          const to = run(`show ${task} ${a.step} 0`);
          const same = to.kind === "stop" && to.stop.depth === here.depth - frame && to.stop.born === here.born;
          s.out(`\`${rest}\`${same ? "" : ` of ${of}`} ${did} in this step:\n`);
          move(to);
        }
        break;
      }
      case "where": {
        const a = run(`where ${at} 0`);
        s.out(a.kind === "stop" ? a.stop.body : "interrupted\n");
        break;
      }
      case "output":
        run(`output ${at} 0`, { output: true });
        break;
      case "task": {
        const wanted = rest === "main" ? 0 : /^\d{1,9}$/.test(rest) ? Number(rest) : -1;
        const t = tasks[wanted];
        if (!many) s.out("the program has no tasks\n");
        else if (rest === "") s.out(listTasks(tasks, task));
        else if (t === undefined) s.out(`\`task\` needs a number from 0 to ${tasks.length - 1}; \`task\` alone lists them\n`);
        else if (t.steps === 0) s.out(`the recording says nothing of the steps of ${taskName(wanted)}\n`);
        else {
          const was = places.get(wanted);
          move(run(was === undefined ? `show ${wanted} ${t.steps} 0` : `show ${wanted} ${was.step} ${was.frame}`));
        }
        break;
      }
      case "help":
        s.out(HELP);
        break;
      case "quit":
        return 0;
      default:
        s.out(`there is no command \`${typed}\`; \`help\` lists them\n`);
    }
  }
}

function taskName(number: number): string {
  return number === 0 ? "main" : `task ${number}`;
}

/** Of many tasks those that had ended are left out, and there is an end to the others too. */
function listTasks(tasks: Task[], here: number): string {
  const shown = tasks.length <= 20 ? tasks : tasks.filter((t) => t.state !== "ended" || t.number === here).slice(0, 40);
  const lines = shown.map((t) => {
    const steps = `${t.steps} step${t.steps === 1 ? "" : "s"}`;
    const where = t.state === "ended" ? "ended" : `${t.name === "" ? "at its end" : `in ${t.name} at ${t.at}`}${t.state === "ends" ? ", where the run ends" : ""}`;
    const what = t.steps === 0 && t.state === "runs" ? "the recording says nothing of its steps" : `${steps}, ${where}`;
    return `${t.number === here ? "*" : " "} ${taskName(t.number)}: ${what}${t.by === "" ? "" : `; started in ${t.by} at ${t.byAt}`}\n`;
  });
  const ended = tasks.length <= 20 ? 0 : tasks.filter((t) => t.state === "ended" && t.number !== here).length;
  const more = tasks.length - shown.length - ended;
  return lines.join("") + (more > 0 ? `  and ${more} more\n` : "") + (ended > 0 ? `  and ${ended} that had ended\n` : "");
}

/** From `x:0 y:2`. */
function slotsIn(text: string): Map<string, number> {
  return new Map(text.split(" ").filter((s) => s !== "").map((s) => [s.slice(0, s.lastIndexOf(":")), Number(s.slice(s.lastIndexOf(":") + 1))]));
}

function parseAnswer(text: string, what: string): Answer {
  const end = /^(end|interrupted) (\d+) (\d+)\n([^]*)$/.exec(text);
  const last = /^last (\d+) (\w+)\n([^]*)$/.exec(text);
  if (last !== null) return { kind: "last", step: Number(last[1]), what: last[2]!, why: last[3]! };
  if (end !== null) {
    const tasks = end[4]!.split("\n").slice(0, -1).map((line): Task => {
      const [head = "", name = "", at = "", by = "", byAt = ""] = line.split("\t");
      const [number, steps, state] = head.split(" ");
      return { number: Number(number), steps: Number(steps), state: state as Task["state"], name, at, by, byAt };
    });
    return { kind: end[1] as "end" | "interrupted", task: Number(end[2]), step: Number(end[3]), tasks };
  }
  const stop = /^stop (\d+) (\d+) (\d+) (\d+)\n(.*)\n(.*)\n(.*)\n(.*)\n(.*)\n([^]*)$/.exec(text);
  if (stop === null) return { kind: "none" };
  const [, step, before, depth, born, slots, name, at, caller, calledAt, body] = stop;
  const [run, task, , wanted] = what.split(" ");
  const frame = run === "show" ? Number(wanted) : 0;
  return { kind: "stop", stop: { task: Number(task), step: Number(step), frame, before: Number(before), depth: Number(depth), born: Number(born), slots: slotsIn(slots!), name: name!, at: at!, caller: caller!, calledAt: calledAt!, body: body! } };
}

/**
 * `p.xs[3]` in the form that the program takes: one part to a line, `p`, `.xs`, `[i3`. A text is written in
 * hexadecimal, so it can hold anything. Null if it is not a place.
 */
export function parsePlace(text: string): string | null {
  const name = /^[\p{L}_][\p{L}\p{N}_]*/u.exec(text);
  if (name === null) return null;
  const parts = [name[0]];
  const part = /\s*(?:\.\s*([\p{L}\p{N}_]+)|\[\s*(?:(-?\d[\d_]*)|(true|false)|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.[^']*))')\s*\])/uy;
  part.lastIndex = name[0].length;
  while (part.lastIndex < text.length) {
    const m = part.exec(text);
    if (m === null) return null;
    const [, field, int, bool, str, char] = m;
    if (field !== undefined) parts.push(`.${field}`);
    else if (int !== undefined) parts.push(`[i${int.replaceAll("_", "")}`);
    else if (bool !== undefined) parts.push(`[b${bool === "true" ? 1 : 0}`);
    else {
      const value = unescape((str ?? char)!);
      if (value === null) return null;
      if (str !== undefined) parts.push(`[s${Buffer.from(value, "utf8").toString("hex")}`);
      else if ([...value].length === 1) parts.push(`[c${value.codePointAt(0)}`);
      else return null;
    }
  }
  return parts.join("\n");
}

function unescape(text: string): string | null {
  const known: Record<string, string> = { n: "\n", t: "\t", r: "\r", 0: "\0", "\\": "\\", '"': '"', "'": "'", "{": "{", "}": "}" };
  let wrong = false;
  const value = text.replace(/\\(?:u\{([0-9a-fA-F]{1,6})\}|(.))/gu, (_, code: string | undefined, c: string | undefined) => {
    const n = code === undefined ? 0 : parseInt(code, 16);
    const r = c === undefined ? (n <= 0x10ffff ? String.fromCodePoint(n) : undefined) : known[c];
    if (r === undefined) wrong = true;
    return r ?? "";
  });
  return wrong ? null : value;
}
