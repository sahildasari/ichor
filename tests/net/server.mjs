// The server that the `net_` cases of tests/cli/cases.mjs talk to: on this machine only, at a free
// port, with a certificate made for the run. No test goes further than that.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

let calls = 0;

function answer(req, res) {
  let body = "";
  req.setEncoding("utf8").on("data", (d) => (body += d)).on("end", () => {
    const h = req.headers;
    switch (req.url) {
      case "/hello":
        res.setHeader("X-Two", ["one", "two"]);
        return res.end("hi \u00e9\n");
      case "/echo":
        return res.end(`${req.method} [${body}] ${h["x-a"]} ${h["x-blank"] === "" ? "blank" : h["x-blank"]} ${h["user-agent"]} ${h["content-type"]}`);
      case "/hints": // an interim response with headers of its own comes first
        res.writeEarlyHints({ link: "</a.css>; rel=preload" });
        return res.end("after hints");
      case "/moved":
        return res.writeHead(302, { location: "/hello" }).end();
      case "/count":
        return res.end(String(++calls));
      case "/slow":
        return; // no answer, ever
      case "/drip":
        return res.write("part of it");
      case "/binary":
        return res.end(Buffer.from([0x61, 0xff, 0x62]));
      case "/broken":
        res.writeHead(200, { "content-length": "100" });
        res.write("short");
        return setTimeout(() => res.destroy(), 20);
      case "/big": {
        const block = Buffer.alloc(1 << 20, 0x61);
        const more = () => {
          while (!res.destroyed && res.write(block));
        };
        res.on("drain", more);
        return more();
      }
      default:
        return res.writeHead(404).end("no such page");
    }
  });
}

const listen = (server) => new Promise((done) => server.listen(0, "127.0.0.1", () => done(server.address().port)));

/** Starts it and returns the environment that the programs under test get. */
export async function startServer() {
  const dir = mkdtempSync(join(tmpdir(), "ichor-net-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert], { stdio: "pipe" });
  const plain = await listen(http.createServer(answer));
  const secure = await listen(https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, answer));
  return {
    PLAIN: `http://127.0.0.1:${plain}`,
    SECURE: `https://localhost:${secure}`,
    WRONG_NAME: `https://127.0.0.1:${secure}`,
    SSL_CERT_FILE: cert,
    http_proxy: "", https_proxy: "", HTTPS_PROXY: "", all_proxy: "", ALL_PROXY: "",
  };
}
