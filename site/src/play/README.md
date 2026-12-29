# The page that runs programs

| File | Where it runs | What it does |
|---|---|---|
| `play.js` | in the page | the editor and the buttons |
| `worker.js` | in the background | checks a program and turns it into JavaScript |
| `files.js` | in the background | files in memory, in place of `src/files.ts` |
| `sandbox.js` | in a locked frame | runs the program, with no way to reach the page or the network |

[Why the sandbox is safe](../../README.md#the-sandbox). After a change run `node tests/play.mjs`, which needs Playwright.
