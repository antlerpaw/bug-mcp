import test from "node:test";
import assert from "node:assert/strict";
import { handlers, ghApi, parseRateLimit, clampLimit, bugFingerprint, createBugDeduplicator, classifySeverity } from "../server.mjs";

const repo = "antlerpaw/bug-reports";

test("fingerprints normalize case, numbers, URLs, paths and whitespace", () => {
  assert.equal(
    bugFingerprint({ title: "Crash 42 at https://example.test/a", body: "  Save   failed in /home/player/save7 " }),
    bugFingerprint({ title: "CRASH 900 at https://other.test/b", body: "save failed in C:\\Users\\Player\\save9" }),
  );
  assert.notEqual(bugFingerprint({ title: "Audio is silent", body: "" }), bugFingerprint({ title: "Controls are stuck", body: "" }));
});

test("deduplicator counts repeats inside the window and creates a new record after expiry", () => {
  const record = createBugDeduplicator({ windowMs: 1000 });
  const report = { title: "Menu error 12", body: "The menu fails to open" };
  assert.equal(record(report, 100).duplicate, false);
  const duplicate = record({ title: "MENU error 89", body: "The menu fails to open" }, 500);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.repeatCount, 2);
  assert.equal(duplicate.lastOccurrence, 500);
  const expired = record(report, 1501);
  assert.equal(expired.duplicate, false);
  assert.equal(expired.repeatCount, 1);
});

test("severity recognizes critical, high and ordinary reports in Polish and English", () => {
  assert.equal(classifySeverity({ title: "Crash on launch", body: "" }), "critical");
  assert.equal(classifySeverity({ title: "Utrata danych po zapisie", body: "" }), "critical");
  assert.equal(classifySeverity({ title: "Game freezes in menu", body: "" }), "high");
  assert.equal(classifySeverity({ title: "Gra się zawiesza w menu", body: "" }), "high");
  assert.equal(classifySeverity({ title: "Błąd koloru przycisku", body: "" }), "medium");
  assert.equal(classifySeverity({ title: "Missing localization", body: "" }), "low");
});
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
