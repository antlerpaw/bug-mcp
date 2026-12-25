#!/usr/bin/env node
// Smoke test: spawn the server, initialize, list tools, call list_bug_reports.
// Uses the public GitHub API. If offline, the call still returns structured
// errors per repo and the test passes with a warning.

import { spawn } from "node:child_process";
import readline from "node:readline";
import assert from "node:assert";

const server = spawn("node", [new URL("../server.mjs", import.meta.url).pathname], {
  stdio: ["pipe", "pipe", "inherit"],
});

const pending = new Map();
let nextId = 1;
const rl = readline.createInterface({ input: server.stdout });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
});

function call(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout on ${method}`)), 30000);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

try {
  const init = await call("initialize", { protocolVersion: "2024-11-05" });
  assert.equal(init.result.serverInfo.name, "antlerpaw-bug-mcp");
  server.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"
  );

  const list = await call("tools/list", {});
  const names = list.result.tools.map((t) => t.name);
  assert.deepEqual(names, ["list_bug_reports", "get_bug_report", "triage_bug_report"]);
  console.log("tools:", names.join(", "));

  const res = await call("tools/call", {
    name: "list_bug_reports",
    arguments: { repo: "antlerpaw/bug-reports", state: "all", limit: 5 },
  });
  assert.ok(!res.result.isError, JSON.stringify(res.result));
  const data = res.result.structuredContent;
  assert.equal(typeof data.count, "number");
  assert.ok(Array.isArray(data.reports));
  if (data.errors.length) {
    console.log("warning, API unreachable, structured errors:", data.errors);
  } else {
    console.log(`list_bug_reports ok, ${data.count} report(s) in antlerpaw/bug-reports`);
    for (const r of data.reports) console.log(`  #${r.number} [${r.state}] ${r.title}`);
  }

  console.log("smoke test passed");
} finally {
  server.stdin.end();
  server.kill();
}
