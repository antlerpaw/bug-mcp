import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlers, ghApi, parseRateLimit, clampLimit, bugFingerprint, createBugDeduplicator, classifySeverity, PersistentBugRegistry } from "../server.mjs";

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

test("persistent registry survives restart and respects the dedupe window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bug-registry-"));
  const filePath = join(dir, "registry.json");
  try {
    const first = new PersistentBugRegistry({ filePath, windowMs: 1000 });
    assert.equal((await first.record({ title: "Menu error 12" }, 100)).duplicate, false);
    const restored = new PersistentBugRegistry({ filePath, windowMs: 1000 });
    assert.equal((await restored.record({ title: "MENU error 90" }, 500)).duplicate, true);
    assert.equal((await new PersistentBugRegistry({ filePath, windowMs: 1000 }).record({ title: "Menu error 1" }, 1600)).repeatCount, 1);
    const stored = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(stored.version, 1);
    assert.equal(stored.entries.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("persistent registry ignores malformed files and filters damaged entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bug-registry-"));
  const filePath = join(dir, "registry.json");
  try {
    const registry = new PersistentBugRegistry({ filePath });
    assert.equal((await registry.record({ title: "Fresh report" }, 10)).repeatCount, 1);
    await writeFile(filePath, "{ broken", "utf8");
    const malformed = new PersistentBugRegistry({ filePath });
    assert.equal((await malformed.record({ title: "Fresh report" }, 20)).duplicate, false);
    await writeFile(filePath, JSON.stringify({ version: 1, entries: [
      { fingerprint: "safe record", repeatCount: 2, firstOccurrence: 1, lastOccurrence: 2 },
      { fingerprint: "broken record", repeatCount: -1, firstOccurrence: 1, lastOccurrence: 2 },
      null,
    ] }));
    const restored = await new PersistentBugRegistry({ filePath }).load();
    assert.equal(restored.entries.size, 1);
    assert.equal((await restored.record({ title: "Safe record" }, 3)).duplicate, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("persistent registry rotates oldest entries, caps file size and serializes concurrent writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bug-registry-"));
  const filePath = join(dir, "nested", "registry.json");
  try {
    const registry = new PersistentBugRegistry({ filePath, maxEntries: 2, maxBytes: 512 });
    await Promise.all([
      registry.record({ title: "First unique issue" }, 1),
      registry.record({ title: "Second unique issue" }, 2),
      registry.record({ title: "Third unique issue" }, 3),
    ]);
    const raw = await readFile(filePath, "utf8");
    const saved = JSON.parse(raw);
    assert.ok(Buffer.byteLength(raw) <= 512);
    assert.deepEqual(saved.entries.map((entry) => entry.fingerprint), ["second unique issue", "third unique issue"]);
    await assert.rejects(new PersistentBugRegistry({ filePath, maxBytes: 256 }).record({ title: "x".repeat(300) }, 4), (error) => error.code === "REGISTRY_TOO_LARGE");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("persistent registry validates configuration and report timestamps", async () => {
  assert.throws(() => new PersistentBugRegistry(), /filePath/);
  assert.throws(() => new PersistentBugRegistry({ filePath: "/tmp/x", maxEntries: 0 }), /maxEntries/);
  const dir = await mkdtemp(join(tmpdir(), "bug-registry-"));
  try {
    const registry = new PersistentBugRegistry({ filePath: join(dir, "r.json") });
    await assert.rejects(registry.record({ title: "valid" }, NaN), /timestamp/);
    await assert.rejects(registry.record({}, 1), /title or body/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("persistent registry rejects oversized snapshots without parsing a truncated tail", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bug-registry-"));
  const filePath = join(dir, "registry.json");
  try {
    await writeFile(filePath, JSON.stringify({ version: 1, entries: [
      { fingerprint: "should not load", repeatCount: 2, firstOccurrence: 1, lastOccurrence: 2 },
    ] }).padEnd(300, " "));
    const registry = new PersistentBugRegistry({ filePath, maxBytes: 256 });
    assert.equal((await registry.record({ title: "should not load" }, 3)).duplicate, false);
    assert.equal(registry.entries.size, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("failed registry writes do not mutate memory and can be retried", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bug-registry-"));
  const blocker = join(dir, "blocked");
  try {
    await writeFile(blocker, "file blocks registry directory");
    const registry = new PersistentBugRegistry({ filePath: join(blocker, "registry.json") });
    await assert.rejects(registry.record({ title: "Retryable report" }, 10), (error) => ["EEXIST", "ENOTDIR"].includes(error.code));
    assert.equal(registry.entries.size, 0);
    await rm(blocker);
    await registry.record({ title: "Retryable report" }, 20);
    assert.equal(registry.entries.size, 1);
    assert.equal((await registry.record({ title: "Retryable report" }, 30)).repeatCount, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("concurrent load callers share a complete registry load", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bug-registry-"));
  const filePath = join(dir, "registry.json");
  try {
    await writeFile(filePath, JSON.stringify({ version: 1, entries: [
      { fingerprint: "loaded report", repeatCount: 3, firstOccurrence: 1, lastOccurrence: 2 },
    ] }));
    const registry = new PersistentBugRegistry({ filePath });
    const results = await Promise.all([registry.load(), registry.load(), registry.load()]);
    assert.ok(results.every((result) => result === registry));
    assert.equal(registry.entries.get("loaded report").repeatCount, 3);
  } finally { await rm(dir, { recursive: true, force: true }); }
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
