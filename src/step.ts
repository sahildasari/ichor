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
  show PLACE          print a value in full: x, p.name, xs[3], m["key"]
  where               list the calls that led here
  output              print what the program had printed by now
  quit                end
Short: b n bi ni u d g s w o q. An empty line repeats the last command.
`;

const SHORT: Record<string, string> = {
  b: "back", n: "next", bi: "back in", ni: "next in", u: "up", d: "down", g: "go", s: "show", w: "where", o: "output", q: "quit", h: "help", "?": "help",
};

/** Where the session is, as the program said when it stopped there. */
interface Stop {
  step: number;
  /** 0 is the function that the step is in, 1 its caller, .. */
  frame: number;
  /** the step before this one in the function shown, or the one that called it; 0 at the first */
  before: number;
  /** callers of the innermost function */
  depth: number;
  name: string;
  at: string;
  caller: string;
  calledAt: string;
  body: string;
}

type Answer = { kind: "stop"; stop: Stop } | { kind: "end" | "interrupted"; step: number } | { kind: "none" };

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
  const last = first.step;
  let here: Stop;

  const header = (p: Stop): string => {
    const line = /^(.*):(\d+)$/.exec(p.at);
    const text = line === null ? undefined : s.sources.get(line[1]!)?.split("\n")[Number(line[2]) - 1];
    const called = p.caller === "" ? "" : `, called from ${p.caller} at ${p.calledAt}`;
    return `step ${p.step}, ${p.name}${called}\n${text === undefined ? `  ${p.at}` : `${line![2]!.padStart(4)} | ${text.trimEnd()}`}\n`;
  };

  /** Goes where the answer says, or tells why not. */
  const move = (a: Answer): boolean => {
    if (a.kind === "stop") {
      here = a.stop;
      s.out(header(here) + here.body);
      return true;
    }
    if (a.kind === "interrupted" && a.step > 0) return move(run(`show ${a.step} 0`));
    if (a.kind === "end") s.out(`the program ends first, at step ${a.step}\n`);
    else s.err("error: the program did not get to that step\n");
    return false;
  };

  if (!move(run(`show ${last} 0`))) return 1;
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
    const { step, frame } = here;
    switch (rest === "" || command === "go" || command === "show" ? command : `${command} ${rest}`) {
      case "":
        break;
      case "back":
      case "back in": {
        const to = command === "back" && rest === "" ? here.before : step - 1;
        if (to < 1) s.out("this is the first step\n");
        else move(run(`show ${to} 0`));
        break;
      }
      case "next":
      case "next in":
        if (step >= last) s.out("this is the last step\n");
        else move(run(command === "next" && rest === "" ? `next ${step} ${frame}` : `show ${step + 1} 0`));
        break;
      case "up":
        if (frame >= here.depth) s.out(`${here.name} has no caller\n`);
        else move(run(`show ${step} ${frame + 1}`));
        break;
      case "down":
        if (frame === 0) s.out(`${here.name} is the function that this step is in\n`);
        else move(run(`show ${step} ${frame - 1}`));
        break;
      case "go":
        if (!/^\d{1,15}$/.test(rest) || Number(rest) < 1 || Number(rest) > last) s.out(`\`go\` needs a step from 1 to ${last}\n`);
        else move(run(`show ${Number(rest)} 0`));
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
        const a = run(`show ${step} ${frame}`, { place });
        s.out(a.kind === "stop" ? a.stop.body : "interrupted\n");
        break;
      }
      case "where": {
        const a = run(`where ${step} 0`);
        s.out(a.kind === "stop" ? a.stop.body : "interrupted\n");
        break;
      }
      case "output":
        run(`show ${step} 0`, { output: true });
        break;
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

function parseAnswer(text: string, what: string): Answer {
  const end = /^(end|interrupted) (\d+)\n$/.exec(text);
  if (end !== null) return { kind: end[1] as "end" | "interrupted", step: Number(end[2]) };
  const stop = /^stop (\d+) (\d+) (\d+)\n(.*)\n(.*)\n(.*)\n(.*)\n([^]*)$/.exec(text);
  if (stop === null) return { kind: "none" };
  const [, step, before, depth, name, at, caller, calledAt, body] = stop;
  const frame = what.startsWith("show ") ? Number(what.split(" ")[2]) : 0;
  return { kind: "stop", stop: { step: Number(step), frame, before: Number(before), depth: Number(depth), name: name!, at: at!, caller: caller!, calledAt: calledAt!, body: body! } };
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
