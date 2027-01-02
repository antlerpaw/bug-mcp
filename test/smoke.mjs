import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlers, ghApi, parseRateLimit, clampLimit, bugFingerprint, createBugDeduplicator, classifySeverity, PersistentBugRegistry, prioritizeBugReports, scoreBugReport, createBugQueueReport, createBugTrendReport, aggregateBugLabels, handleMessage } from "../server.mjs";

const repo = "antlerpaw/bug-reports";

test("search MCP sends scoped phrase search and returns bounded results without authors", async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async url => {
    request = new URL(url);
    return { ok: true, json: async () => ({ total_count: 2, incomplete_results: true, items: [{ repository_url: `https://api.github.com/repos/${repo}`, number: 7, title: "Menu error", body: "the screen freezes", user: { login: "private" }, labels: [] }] }) };
  };
  try {
    const messages = [];
    await handleMessage({ id: 1, method: "tools/list" }, msg => messages.push(msg));
    await handleMessage({ id: 2, method: "tools/call", params: { name: "search_bug_reports", arguments: { query: " screen freezes ", repo, state: "open", limit: 1 } } }, msg => messages.push(msg));
    assert.ok(messages[0].result.tools.some(tool => tool.name === "search_bug_reports"));
    const result = messages[1].result.structuredContent;
    assert.equal(result.count, 1); assert.equal(result.total_count, 2); assert.equal(result.incomplete_results, true);
    assert.equal(result.reports[0].severity, "high"); assert.ok(!Object.hasOwn(result.reports[0], "author"));
    assert.equal(request.pathname, "/search/issues");
    assert.equal(request.searchParams.get("q"), `"screen freezes" in:title,body is:issue repo:${repo} is:open`);
    assert.equal(request.searchParams.get("per_page"), "1");
    await handlers.search_bug_reports({ query: "menu" });
    assert.equal((request.searchParams.get("q").match(/repo:/g) || []).length, 3);
  } finally { globalThis.fetch = originalFetch; }
});

test("search validates input before network and propagates GitHub errors through MCP", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("offline"); };
  try {
    for (const query of [undefined, " ", "-", 'x" repo:other', "x\n\u0000", "x".repeat(201)]) await codeOf(handlers.search_bug_reports({ query }), "INVALID_QUERY");
    for (const limit of [0, 101, 1.5, "1", null]) await codeOf(handlers.search_bug_reports({ query: "menu", limit }), "INVALID_LIMIT");
    await codeOf(handlers.search_bug_reports({ query: "menu", repo: "" }), "INVALID_REPO");
    await codeOf(handlers.search_bug_reports({ query: "menu", state: "bad" }), "INVALID_STATE");
    await codeOf(handlers.search_bug_reports({ query: "menu", extra: true }), "INVALID_ARGUMENTS");
    assert.equal(calls, 0);
    const messages = [];
    await handleMessage({ id: 1, method: "tools/call", params: { name: "search_bug_reports", arguments: { query: "menu" } } }, msg => messages.push(msg));
    assert.equal(messages[0].result.isError, true); assert.equal(messages[0].result.structuredContent.error.code, "NETWORK_ERROR");
  } finally { globalThis.fetch = originalFetch; }
});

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

test("registry exports portable JSON and imports with merge and replace reports", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bug-registry-transfer-"));
  const filePath = join(dir, "registry.json");
  try {
    const registry = new PersistentBugRegistry({ filePath, maxEntries: 4 });
    await registry.record({ title: "Existing report" }, 10);
    const document = { version: 1, entries: [
      { fingerprint: "existing report", repeatCount: 4, firstOccurrence: 1, lastOccurrence: 20 },
      { fingerprint: "imported report", repeatCount: 2, firstOccurrence: 5, lastOccurrence: 15 },
    ] };
    const merged = await registry.importRegistry(JSON.stringify(document));
    assert.deepEqual(merged.raport_pl, { tryb: "scalono wpisy", wczytano: 2, w_rejestrze: 2, odrzucono: 0 });
    assert.equal(registry.entries.get("existing report").repeatCount, 4);
    const exported = await registry.exportRegistry();
    assert.equal(exported.format, "antlerpaw-bug-dedupe");
    assert.equal(exported.entry_count, 2);
    assert.deepEqual(JSON.parse(exported.json).entries.map((entry) => entry.fingerprint), ["imported report", "existing report"]);
    const replaced = await registry.importRegistry(JSON.stringify({ version: 1, entries: [document.entries[1]] }), { mode: "replace" });
    assert.equal(replaced.raport_pl.tryb, "zastąpiono rejestr");
    assert.deepEqual([...registry.entries.keys()], ["imported report"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("registry import rejects malformed schema, entries, oversize and entry count without changing state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bug-registry-transfer-"));
  const filePath = join(dir, "registry.json");
  try {
    const registry = new PersistentBugRegistry({ filePath, maxEntries: 1, maxBytes: 512 });
    await registry.record({ title: "Keep this" }, 10);
    await assert.rejects(registry.importRegistry("{"), (error) => error.code === "INVALID_IMPORT_JSON");
    await assert.rejects(registry.importRegistry(JSON.stringify({ version: 2, entries: [] })), (error) => error.code === "INVALID_IMPORT_SCHEMA");
    await assert.rejects(registry.importRegistry(JSON.stringify({ version: 1, entries: [{ fingerprint: "x", repeatCount: 0, firstOccurrence: 1, lastOccurrence: 1 }] })), (error) => error.code === "INVALID_IMPORT_ENTRIES" && error.details.raport_pl.liczba_blednych_wpisow === 1);
    await assert.rejects(registry.importRegistry(JSON.stringify({ version: 1, entries: [{ fingerprint: "a", repeatCount: 1, firstOccurrence: 1, lastOccurrence: 1 }, { fingerprint: "b", repeatCount: 1, firstOccurrence: 1, lastOccurrence: 1 }] })), (error) => error.code === "IMPORT_TOO_MANY_ENTRIES");
    await assert.rejects(registry.importRegistry(" ".repeat(513)), (error) => error.code === "IMPORT_TOO_LARGE");
    assert.deepEqual([...registry.entries.keys()], ["keep this"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("registry import and export are exposed as validated MCP tools", async () => {
  await codeOf(handlers.import_dedupe_registry({ file_path: "x", json: JSON.stringify({ version: 1, entries: [] }), stray: true }), "INVALID_ARGUMENTS");
  await codeOf(handlers.export_dedupe_registry({ file_path: "" }), "INVALID_ARGUMENTS");
});

test("severity recognizes critical, high and ordinary reports in Polish and English", () => {
  assert.equal(classifySeverity({ title: "Crash on launch", body: "" }), "critical");
  assert.equal(classifySeverity({ title: "Utrata danych po zapisie", body: "" }), "critical");
  assert.equal(classifySeverity({ title: "Game freezes in menu", body: "" }), "high");
  assert.equal(classifySeverity({ title: "Gra się zawiesza w menu", body: "" }), "high");
  assert.equal(classifySeverity({ title: "Błąd koloru przycisku", body: "" }), "medium");
  assert.equal(classifySeverity({ title: "Missing localization", body: "" }), "low");
});

test("report prioritization groups cross-repo duplicates and ranks severity first", () => {
  const reports = [
    { repo: "antlerpaw/snake-3d", number: 8, title: "Menu error 42", body: "Menu will not open", severity: "medium", created_at: "2026-01-02", updated_at: "2026-01-04" },
    { repo: "antlerpaw/bug-reports", number: 3, title: "MENU ERROR 99", body: "Menu will not open", severity: "medium", created_at: "2026-01-01", updated_at: "2026-01-03" },
    { repo: "antlerpaw/puppygirl-vs-jelenie", number: 11, title: "Crash 5 on launch", body: "", severity: "critical", created_at: "2026-01-03", updated_at: "2026-01-03" },
    { repo: "antlerpaw/snake-3d", number: 9, title: "Different sound issue", body: "Audio silent", severity: "low", created_at: "2026-01-02", updated_at: "2026-01-05" },
  ];
  const result = prioritizeBugReports(reports);
  assert.equal(result[0].number, 11);
  assert.equal(result[1].number, 3);
  assert.equal(result[1].duplicate_count, 2);
  assert.equal(result[1].duplicate_of, null);
  assert.deepEqual(result[2].duplicate_of, { repo: "antlerpaw/bug-reports", number: 3 });
  assert.equal(result[3].severity, "low");
  assert.equal(prioritizeBugReports([]).length, 0);
});

test("priority score explains severity, labels and duplicate volume at escalation boundaries", () => {
  const normal = scoreBugReport({ severity: "low" });
  assert.equal(normal.score, 10);
  assert.equal(normal.escalation, "normal");
  assert.deepEqual(normal.factors, [{ name: "severity", points: 10, detail: "low report" }]);

  const priority = scoreBugReport({ severity: "medium", labels: ["blocker"] });
  assert.equal(priority.score, 50);
  assert.equal(priority.escalation, "priority");
  const urgent = scoreBugReport({ severity: "high", labels: ["mobile"], duplicate_count: 2 });
  assert.equal(urgent.score, 65);
  assert.equal(urgent.escalation, "priority");
  const exactUrgent = scoreBugReport({ severity: "critical", labels: ["mobile"] });
  assert.equal(exactUrgent.score, 80);
  assert.equal(exactUrgent.escalation, "urgent");
  assert.deepEqual(exactUrgent.thresholds, { urgent: 75, priority: 45 });
});

test("priority scoring clamps volume, caps total and rejects invalid duplicate counts", () => {
  const many = scoreBugReport({ severity: "critical", labels: ["blocker", "mobile"] }, { duplicateCount: 20 });
  assert.equal(many.score, 100);
  assert.equal(many.factors.find((factor) => factor.name === "duplicate_reports").points, 15);
  assert.equal(many.escalation, "urgent");
  assert.throws(() => scoreBugReport({}, { duplicateCount: 0 }), TypeError);
  assert.throws(() => scoreBugReport({}, { duplicateCount: 1.5 }), TypeError);
});

test("queue report combines priority, duplicate grouping, SLA deadlines and useful totals", () => {
  const now = Date.parse("2026-01-04T00:00:00Z");
  const reports = [
    { repo, number: 1, title: "Crash on launch", body: "", created_at: "2026-01-03T18:00:00Z", labels: ["blocker"] },
    { repo: "antlerpaw/snake-3d", number: 2, title: "CRASH 88 on launch", body: "", created_at: "2026-01-03T20:00:00Z", labels: [] },
    { repo, number: 3, title: "Color error", body: "", created_at: "2025-12-31T00:00:00Z", labels: [] },
    { repo, number: 4, title: "No timestamp issue", body: "", created_at: "unknown", labels: [] },
  ];
  const result = createBugQueueReport(reports, { now, errors: [{ repo, error: "rate limited" }] });
  assert.equal(result.summary.report_count, 4);
  assert.equal(result.summary.unique_count, 3);
  assert.equal(result.summary.duplicate_count, 1);
  assert.equal(result.summary.overdue_count, 2);
  assert.equal(result.summary.unknown_age_count, 1);
  assert.equal(result.summary.urgent_count, 1);
  assert.equal(result.reports[0].sla_target_hours, 4);
  assert.equal(result.reports[0].sla_status, "overdue");
  assert.equal(result.reports[0].age_hours, 6);
  assert.equal(result.reports.find((item) => item.number === 2).duplicate_of.number, 1);
  assert.equal(result.reports.find((item) => item.number === 4).sla_status, "unknown");
  assert.deepEqual(result.errors, [{ repo, error: "rate limited" }]);
});

test("queue report validates SLA configuration and tool arguments", async () => {
  assert.throws(() => createBugQueueReport([], { slaHours: { critical: -1, high: 24, medium: 72, low: 168 } }), /non-negative/);
  assert.throws(() => createBugQueueReport([], { now: NaN }), /timestamp/);
  await codeOf(handlers.bug_queue_report({ stray: true }), "INVALID_ARGUMENTS");
  await codeOf(handlers.bug_queue_report({ sla_hours: { urgent: 1 } }), "INVALID_SLA");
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

const trendAsOf = "2026-02-15T12:00:00Z";
const trendItem = (created_at, extra = {}) => ({ created_at, repo: "example/game", severity: "low", status: "open", ...extra });

test("trend: empty list has fourteen zero days", () => {
  const { report, markdown } = createBugTrendReport({ reports: [], as_of: trendAsOf });
  assert.equal(report.daily.length, 14); assert.equal(report.total, 0);
  assert.equal(report.average_close_hours, null); assert.match(markdown, /brak danych/);
});

test("trend: window includes both boundary days in UTC", () => {
  const reports = [trendItem("2026-02-12"), trendItem("2026-02-13"), trendItem("2026-02-15T00:30:00+01:00", { status: "closed", closed_at: "2026-02-15T10:00:00Z" })];
  const { report } = createBugTrendReport({ reports, days: 3, as_of: trendAsOf });
  assert.deepEqual(report.daily, [{ date: "2026-02-13", created: 1, closed: 0 }, { date: "2026-02-14", created: 1, closed: 0 }, { date: "2026-02-15", created: 0, closed: 1 }]);
});

test("trend: age buckets include each boundary exactly once", () => {
  const dates = [0, 1, 2, 7, 8, 30, 31].map(days => trendItem(new Date(Date.parse(trendAsOf) - days * 86400000).toISOString()));
  assert.deepEqual(createBugTrendReport({ reports: dates, as_of: trendAsOf }).report.open_age, { "0-1d": 2, "2-7d": 2, "8-30d": 2, "30d+": 1 });
});

test("trend: average uses only closed reports with dates", () => {
  const reports = [trendItem("2026-02-10T00:00:00Z", { status: "closed", closed_at: "2026-02-11T00:00:00Z" }), trendItem("2026-02-10T00:00:00Z", { status: "closed", closed_at: "2026-02-13T00:00:00Z" }), trendItem("2026-02-10", { status: "closed" })];
  const result = createBugTrendReport({ reports, as_of: trendAsOf }).report;
  assert.equal(result.average_close_hours, 48); assert.equal(result.closed_with_date, 2);
});

test("trend: invalid and impossible dates return Polish errors", () => {
  for (const date of ["2026-02-30", "bad", "2026-01-01T00:00:00"]) assert.throws(() => createBugTrendReport({ reports: [trendItem(date)], as_of: trendAsOf }), /Nieprawidłowa data/);
});

test("trend: severity and status distributions cover the full list", () => {
  const reports = [trendItem("2026-01-01", { severity: "critical" }), trendItem("2026-02-01", { severity: "high", status: "closed" }), trendItem("2026-02-01", { severity: "high" }), trendItem("2026-02-01", { severity: "medium" })];
  const result = createBugTrendReport({ reports, days: 1, as_of: trendAsOf }).report;
  assert.deepEqual(result.severity, { critical: 1, high: 2, medium: 1, low: 0 }); assert.deepEqual(result.status, { open: 3, closed: 1 });
});

test("trend: rejects invalid window and missing fields", () => {
  for (const days of [0, 367, 1.5, "14"]) assert.throws(() => createBugTrendReport({ reports: [], days }), /Pole days/);
  assert.throws(() => createBugTrendReport({ reports: [{}] }), /repo/);
  assert.throws(() => createBugTrendReport({ reports: [trendItem("2026-01-01", { severity: "unknown" })] }), /severity/);
});

test("trend: rejects inconsistent and future dates", () => {
  assert.throws(() => createBugTrendReport({ reports: [trendItem("2026-02-10", { status: "closed", closed_at: "2026-02-09" })], as_of: trendAsOf }), /wcześniejsza/);
  assert.throws(() => createBugTrendReport({ reports: [trendItem("2026-02-16")], as_of: trendAsOf }), /poza datę/);
  assert.throws(() => createBugTrendReport({ reports: [trendItem("2026-02-10", { closed_at: "2026-02-11" })], as_of: trendAsOf }), /otwarte/);
});

test("trend: MCP exposes Markdown and structured JSON", async () => {
  const messages = [];
  await handleMessage({ id: 1, method: "tools/list" }, message => messages.push(message));
  assert.ok(messages[0].result.tools.some(tool => tool.name === "bug_trend_report"));
  await handleMessage({ id: 2, method: "tools/call", params: { name: "bug_trend_report", arguments: { reports: [], as_of: trendAsOf } } }, message => messages.push(message));
  assert.match(messages[1].result.content[0].text, /^# Raport/);
  assert.deepEqual(JSON.parse(messages[1].result.content[1].text), messages[1].result.structuredContent.report);
  await handleMessage({ id: 3, method: "tools/call", params: { name: "bug_trend_report", arguments: { reports: "bad" } } }, message => messages.push(message));
  assert.equal(messages[2].result.isError, true); assert.match(messages[2].result.structuredContent.error.message, /listą/);
});

test("list and queue paginate each repository and exclude pull requests", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    requests.push(parsed);
    const page = Number(parsed.searchParams.get("page"));
    const issues = page === 1 ? [
      { number: 10, title: "New issue", labels: [], created_at: "2026-01-01", updated_at: "2026-01-01" },
      { number: 11, title: "Pull request", pull_request: {} },
    ] : [{ number: 3, title: "Older issue", labels: [], created_at: "2025-01-01", updated_at: "2025-01-01" }];
    return { ok: true, json: async () => issues };
  };
  try {
    const first = await handlers.list_bug_reports({ repo, limit: 2 });
    assert.deepEqual(first.reports.map(item => item.number), [10]);
    assert.deepEqual(first.pagination[repo], { page: 1, per_page: 2, next_page: 2 });
    const second = await handlers.bug_queue_report({ repo, limit: 2, page: 2 });
    assert.deepEqual(second.reports.map(item => item.number), [3]);
    assert.equal(second.pagination[repo].next_page, null);
    assert.deepEqual(requests.map(url => url.searchParams.get("page")), ["1", "2"]);
    assert.ok(requests.every(url => url.searchParams.get("per_page") === "2"));
    for (const page of [0, -1, 1.5, "2", Number.MAX_SAFE_INTEGER]) {
      await codeOf(handlers.list_bug_reports({ page }), "INVALID_PAGE");
      await codeOf(handlers.bug_queue_report({ page }), "INVALID_PAGE");
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("pagination identifies successful repositories when another request fails", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url.includes("/snake-3d/")) throw new Error("offline");
    return { ok: true, json: async () => [] };
  };
  try {
    const result = await handlers.list_bug_reports({ page: 3 });
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].repo, "antlerpaw/snake-3d");
    assert.equal(result.pagination["antlerpaw/snake-3d"], undefined);
    assert.equal(result.pagination[repo].page, 3);
    assert.equal(result.pagination[repo].next_page, null);
  } finally { globalThis.fetch = originalFetch; }
});

test("stale report filters, sorts and counts unknown activity on the fetched page", async () => {
  const originalFetch = globalThis.fetch;
  const now = Date.now();
  const date = days => new Date(now - days * 86400000).toISOString();
  globalThis.fetch = async () => ({ ok: true, json: async () => [
    { number: 1, title: "Crash", updated_at: date(20), user: { login: "private" } },
    { number: 2, title: "Crash", updated_at: date(40) },
    { number: 3, title: "Crash", updated_at: date(2) },
    { number: 4, title: "Crash", updated_at: null },
    { number: 5, title: "Crash", updated_at: "invalid" },
    { number: 6, title: "Minor", updated_at: date(100) },
    { number: 7, pull_request: {} },
  ] });
  try {
    const result = await handlers.bug_stale_report({ repo, days: 14, severity: "critical", limit: 7 });
    assert.deepEqual(result.reports.map(item => item.number), [2, 1]);
    assert.equal(result.summary.count, 2);
    assert.equal(result.summary.oldest.number, 2);
    assert.equal(result.summary.unknown_activity_count, 2);
    assert.equal(result.pagination[repo].next_page, 2);
    assert.ok(!Object.hasOwn(result.reports[1], "author"));
    const empty = await handlers.bug_stale_report({ repo, days: 366 });
    assert.equal(empty.summary.oldest, null);
    assert.equal(empty.summary.count, 0);
    const messages = [];
    await handleMessage({ id: 1, method: "tools/list" }, message => messages.push(message));
    await handleMessage({ id: 2, method: "tools/call", params: { name: "bug_stale_report", arguments: { repo, days: 14 } } }, message => messages.push(message));
    assert.ok(messages[0].result.tools.some(tool => tool.name === "bug_stale_report"));
    assert.equal(messages[1].result.structuredContent.summary.count, 3);
  } finally { globalThis.fetch = originalFetch; }
});

test("stale report validates arguments before fetching", async () => {
  for (const days of [0, 367, 1.5, "14", null]) await codeOf(handlers.bug_stale_report({ days }), "INVALID_ARGUMENTS");
  await codeOf(handlers.bug_stale_report({ severity: "unknown" }), "INVALID_ARGUMENTS");
  await codeOf(handlers.bug_stale_report({ repo: "" }), "INVALID_REPO");
  await codeOf(handlers.bug_stale_report({ page: 0 }), "INVALID_PAGE");
  await codeOf(handlers.bug_stale_report({ limit: "1" }), "INVALID_LIMIT");
  await codeOf(handlers.bug_stale_report({ extra: true }), "INVALID_ARGUMENTS");
});


test("label aggregation handles empty reports", () => {
  assert.deepEqual(aggregateBugLabels([]), { report_count: 0, unlabeled_count: 0, labels: [], pairs: [] });
});

test("label aggregation deduplicates labels per issue and counts unlabeled issues", () => {
  const result = aggregateBugLabels([{ labels: ["b", "a", "a", "b"] }, { labels: [] }, {}, { labels: ["a"] }]);
  assert.equal(result.report_count, 4);
  assert.equal(result.unlabeled_count, 2);
  assert.deepEqual(result.labels, [{ label: "a", count: 2 }, { label: "b", count: 1 }]);
  assert.deepEqual(result.pairs, [{ labels: ["a", "b"], count: 1 }]);
});

test("label aggregation sorts by count and limits pairs deterministically", () => {
  const reports = [{ labels: ["c", "b", "a"] }, { labels: ["c", "b"] }, { labels: ["c", "a"] }];
  const result = aggregateBugLabels(reports, 2);
  assert.deepEqual(result.labels, [{ label: "c", count: 3 }, { label: "a", count: 2 }, { label: "b", count: 2 }]);
  assert.deepEqual(result.pairs, [{ labels: ["a", "c"], count: 2 }, { labels: ["b", "c"], count: 2 }]);
});

test("label report MCP scopes requests, excludes pull requests and returns partial errors", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async url => {
    requests.push(new URL(url));
    if (url.includes("/snake-3d/")) throw new Error("private detail");
    return { ok: true, json: async () => [{ number: 1, labels: [{ name: "pex" }, { name: "senis" }], user: { login: "private" } }, { number: 2, pull_request: {}, labels: [] }] };
  };
  try {
    const messages = [];
    await handleMessage({ id: 1, method: "tools/list" }, message => messages.push(message));
    await handleMessage({ id: 2, method: "tools/call", params: { name: "bug_label_report", arguments: { state: "closed", limit: 2, page: 3, pair_limit: 1 } } }, message => messages.push(message));
    assert.ok(messages[0].result.tools.some(tool => tool.name === "bug_label_report"));
    const result = messages[1].result.structuredContent;
    assert.equal(result.report_count, 2);
    assert.deepEqual(result.pairs, [{ labels: ["pex", "senis"], count: 2 }]);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].repo, "antlerpaw/snake-3d");
    assert.doesNotMatch(JSON.stringify(result), /private/);
    assert.equal(result.pagination[repo].next_page, 4);
    assert.ok(requests.every(url => url.searchParams.get("state") === "closed" && url.searchParams.get("page") === "3"));
  } finally { globalThis.fetch = originalFetch; }
});

test("label report validates arguments before fetching", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("unexpected"); };
  try {
    await codeOf(handlers.bug_label_report({ repo: "" }), "INVALID_REPO");
    await codeOf(handlers.bug_label_report({ state: "bad" }), "INVALID_STATE");
    await codeOf(handlers.bug_label_report({ limit: "2" }), "INVALID_LIMIT");
    await codeOf(handlers.bug_label_report({ page: 0 }), "INVALID_PAGE");
    for (const pair_limit of [0, 101, 1.5, "2", null]) await codeOf(handlers.bug_label_report({ pair_limit }), "INVALID_ARGUMENTS");
    await codeOf(handlers.bug_label_report({ extra: true }), "INVALID_ARGUMENTS");
    assert.equal(calls, 0);
  } finally { globalThis.fetch = originalFetch; }
});
