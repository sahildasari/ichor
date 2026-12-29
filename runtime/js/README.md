# JavaScript runtime

`rt.js` does for programs on the website what the C files in [`runtime/`](../README.md) do for native ones.
`src/emit_js*.ts` writes the code that calls it.

After a change run `node tests/js.mjs`. It runs the test programs as JavaScript and expects the results that the native ones
have.
