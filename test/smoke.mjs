import test from "node:test";
import assert from "node:assert/strict";
import { handlers, ghApi, parseRateLimit, clampLimit } from "../server.mjs";

const repo = "antlerpaw/bug-reports";
async function codeOf(promise, code) {
  await assert.rejects(promise, (error) => error.code === code);
}

test("validates list arguments and clamps finite limits", async () => {
  await codeOf(handlers.list_bug_reports({ repo: "someone/else" }), "INVALID_REPO");
  await codeOf(handlers.list_bug_reports({ state: "pending" }), "INVALID_STATE");
  await codeOf(handlers.list_bug_reports({ label: "bad,label" }), "INVALID_LABEL");
  await codeOf(handlers.list_bug_reports({ limit: "5" }), "INVALID_LIMIT");
  await codeOf(handlers.list_bug_reports({ unexpected: true }), "INVALID_ARGUMENTS");
  assert.equal(clampLimit(999), 100);
  assert.equal(clampLimit(-3), 1);
  assert.equal(clampLimit(2.9), 2);
  assert.equal(clampLimit(undefined), 20);
});

test("validates issue number, label array and comment boundaries", async () => {
  await codeOf(handlers.get_bug_report({ repo, number: "1" }), "INVALID_ISSUE_NUMBER");
  await codeOf(handlers.get_bug_report({ repo, number: 0 }), "INVALID_ISSUE_NUMBER");
  await codeOf(handlers.triage_bug_report({ repo, number: 1, labels: "safe" }), "INVALID_LABELS");
  await codeOf(handlers.triage_bug_report({ repo, number: 1, labels: ["x; touch /tmp/pwned"] }), "INVALID_LABEL");
  await codeOf(handlers.triage_bug_report({ repo, number: 1, labels: ["a".repeat(51)] }), "INVALID_LABEL");
  await codeOf(handlers.triage_bug_report({ repo, number: 1, comment: "x".repeat(10001) }), "COMMENT_TOO_LONG");
  await codeOf(handlers.triage_bug_report({ repo, number: 1, comment: 42 }), "INVALID_COMMENT");
});

test("strips control characters from comments before CLI input", async () => {
  const original = process.env.PATH;
  process.env.PATH = "";
  try {
    const result = await handlers.triage_bug_report({ repo, number: 7, comment: "hello\u0000\u001b[31m world" });
    assert.equal(result.done, false);
    assert.match(result.run_these[0], /hello\[31m world/);
    assert.doesNotMatch(result.run_these[0], /\\u0000/);
  } finally { process.env.PATH = original; }
});

test("parses Retry-After and rate reset headers", () => {
  const headers = (entries) => ({ get: (name) => entries[name] ?? null });
  assert.equal(parseRateLimit({ headers: headers({ "retry-after": "12" }) }, 0), 12);
  assert.equal(parseRateLimit({ headers: headers({ "retry-after": "1970-01-01T00:00:10Z" }) }, 0), 10);
  assert.equal(parseRateLimit({ headers: headers({ "x-ratelimit-reset": "20" }) }, 10000), 10);
  assert.equal(parseRateLimit({ headers: headers({}) }, 0), null);
});

test("GitHub rate limiting and network errors are structured and contain no response body", async () => {
  await assert.rejects(ghApi("/repos/x/y", async () => ({ ok: false, status: 429, headers: { get: (k) => k === "retry-after" ? "8" : null } })), (e) => e.code === "RATE_LIMITED" && e.details.retry_after_seconds === 8);
  await assert.rejects(ghApi("/repos/x/y", async () => ({ ok: false, status: 403, headers: { get: (k) => k === "x-ratelimit-reset" ? "20" : null } })), (e) => e.code === "RATE_LIMITED" && e.details.retry_after_seconds === 0);
  await assert.rejects(ghApi("/repos/x/y", async () => { throw new Error("private network detail"); }), (e) => e.code === "NETWORK_ERROR" && !e.message.includes("private"));
});

test("write payload metacharacters remain a single argv value in generated command", async () => {
  const original = process.env.PATH;
  process.env.PATH = "";
  try {
    const result = await handlers.triage_bug_report({ repo, number: 9, labels: ["safe-label"], comment: "$(touch /tmp/nope); `id`" });
    assert.equal(result.done, false);
    assert.match(result.run_these[1], /\$\(touch \/tmp\/nope\)/);
    assert.match(result.run_these[1], /`id`/);
  } finally { process.env.PATH = original; }
});
