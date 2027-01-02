#!/usr/bin/env node
// Antler & Paw bug reports MCP server.
// Zero dependencies. MCP over stdio, JSON-RPC 2.0, newline delimited.
// Reads use the public GitHub API. Writes go through the gh CLI,
// so no tokens live in this code or config.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import readline from "node:readline";
import { readFile, mkdir, writeFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

const execFileAsync = promisify(execFile);

const DEFAULT_REPOS = [
  "antlerpaw/bug-reports",
  "antlerpaw/snake-3d",
  "antlerpaw/puppygirl-vs-jelenie",
];
const ALLOWED_REPOS = new Set(DEFAULT_REPOS);
const MAX_LABEL_LENGTH = 50;
const MAX_COMMENT_LENGTH = 10000;
export const DEFAULT_DEDUPE_WINDOW_MS = 15 * 60 * 1000;

function normalizeFingerprintText(value) {
  return String(value ?? "")
    .toLocaleLowerCase("en")
    .replace(/\b(?:https?:\/\/|www\.)\S+/giu, " ")
    .replace(/(?:[a-z]:\\|\/|~\/)[^\s"'<>]+/giu, " ")
    .replace(/\b\d+(?:[.,:]\d+)*\b/gu, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/gu, " ");
}

export function bugFingerprint(report = {}) {
  return `${normalizeFingerprintText(report.title)} ${normalizeFingerprintText(report.body ?? report.description)}`.trim().replace(/\s+/gu, " ");
}

const SEVERITY_RULES = [
  ["critical", /\b(?:crash(?:es|ed|ing)?|fatal|data[ -]?loss|lost data|security|breach|exploit|wyciek|utrata danych|utraci(?:ł|ła|li)|crash|awaria krytyczna|zawiesza się przy uruchomieniu)\b/iu],
  ["high", /\b(?:blocker|blocked|unusable|cannot launch|doesn.t start|freez(?:e|es|ing)|corrupt(?:ed|ion)?|blocker|blokuje|nie uruchamia|zawiesza|zamarza|uszkodzone dane)\b/iu],
  ["medium", /\b(?:error|broken|fail(?:ure|ed|s)?|bug|incorrect|błąd|nie działa|problem|wrong|niepoprawn)\b/iu],
];

export function classifySeverity(report = {}) {
  const text = `${report.title ?? ""} ${report.body ?? report.description ?? ""}`;
  for (const [severity, pattern] of SEVERITY_RULES) if (pattern.test(text)) return severity;
  return "low";
}

export function createBugDeduplicator({ windowMs = DEFAULT_DEDUPE_WINDOW_MS } = {}) {
  if (!Number.isFinite(windowMs) || windowMs < 0) throw new TypeError("windowMs must be a non-negative finite number.");
  const recent = new Map();
  return function recordBug(report, now = Date.now()) {
    if (!Number.isFinite(now)) throw new TypeError("now must be a finite timestamp.");
    const fingerprint = bugFingerprint(report);
    if (!fingerprint) throw new TypeError("A title or body is required to fingerprint a report.");
    const previous = recent.get(fingerprint);
    const duplicate = previous && now - previous.lastOccurrence <= windowMs && now >= previous.lastOccurrence;
    const record = duplicate
      ? { ...previous, repeatCount: previous.repeatCount + 1, lastOccurrence: now }
      : { fingerprint, repeatCount: 1, firstOccurrence: now, lastOccurrence: now };
    recent.set(fingerprint, record);
    return { duplicate: Boolean(duplicate), ...record, severity: classifySeverity(report) };
  };
}

// A compact, atomically replaced JSON registry keeps deduplication across restarts.
export class PersistentBugRegistry {
  constructor({ filePath, windowMs = DEFAULT_DEDUPE_WINDOW_MS, maxEntries = 10000, maxBytes = 5 * 1024 * 1024 } = {}) {
    if (typeof filePath !== "string" || !filePath) throw new TypeError("filePath must be a non-empty string.");
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new TypeError("maxEntries must be a positive safe integer.");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 256) throw new TypeError("maxBytes must be a safe integer of at least 256.");
    if (!Number.isFinite(windowMs) || windowMs < 0) throw new TypeError("windowMs must be a non-negative finite number.");
    this.filePath = filePath;
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.entries = new Map();
    this.loaded = false;
    this.loadPromise = null;
    this.writeQueue = Promise.resolve();
  }

  async load() {
    if (this.loaded) return this;
    if (!this.loadPromise) this.loadPromise = (async () => {
      let raw;
      try { raw = await readFile(this.filePath, "utf8"); }
      catch (error) { if (error.code === "ENOENT") { this.loaded = true; return this; } throw error; }
      if (Buffer.byteLength(raw) <= this.maxBytes) {
        let parsed;
        try { parsed = JSON.parse(raw); } catch {}
        if (parsed?.version === 1 && Array.isArray(parsed.entries)) {
          const valid = parsed.entries.filter((entry) => entry && typeof entry.fingerprint === "string" && entry.fingerprint.length > 0 && Number.isSafeInteger(entry.repeatCount) && entry.repeatCount > 0 && Number.isFinite(entry.firstOccurrence) && Number.isFinite(entry.lastOccurrence) && entry.firstOccurrence <= entry.lastOccurrence);
          valid.sort((a, b) => a.lastOccurrence - b.lastOccurrence);
          for (const entry of valid.slice(-this.maxEntries)) this.entries.set(entry.fingerprint, entry);
        }
      }
      this.loaded = true;
      return this;
    })().finally(() => { this.loadPromise = null; });
    return this.loadPromise;
  }

  record(report, now = Date.now()) {
    const operation = this.writeQueue.then(async () => {
    if (!this.loaded) await this.load();
    if (!Number.isFinite(now)) throw new TypeError("now must be a finite timestamp.");
    const fingerprint = bugFingerprint(report);
    if (!fingerprint) throw new TypeError("A title or body is required to fingerprint a report.");
    const previous = this.entries.get(fingerprint);
    const duplicate = Boolean(previous && now >= previous.lastOccurrence && now - previous.lastOccurrence <= this.windowMs);
    const entry = duplicate
      ? { ...previous, repeatCount: previous.repeatCount + 1, lastOccurrence: now }
      : { fingerprint, repeatCount: 1, firstOccurrence: now, lastOccurrence: now };
    const next = new Map(this.entries);
    next.delete(fingerprint);
    next.set(fingerprint, entry);
    while (next.size > this.maxEntries) next.delete(next.keys().next().value);
    await this.writeSnapshot(next);
    this.entries = next;
    return { duplicate, ...entry, severity: classifySeverity(report) };
    });
    this.writeQueue = operation.catch(() => {});
    return operation;
  }

  async writeSnapshot(source = this.entries) {
      const entries = [...source.values()];
      let payload = JSON.stringify({ version: 1, entries });
      while (Buffer.byteLength(payload) > this.maxBytes && entries.length > 1) {
        entries.shift();
        payload = JSON.stringify({ version: 1, entries });
      }
      if (Buffer.byteLength(payload) > this.maxBytes) throw new ToolError("REGISTRY_TOO_LARGE", "A registry entry exceeds the configured size limit.");
      await mkdir(dirname(this.filePath), { recursive: true });
      const tempPath = `${this.filePath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
      try { await writeFile(tempPath, payload, { encoding: "utf8", mode: 0o600 }); await rename(tempPath, this.filePath); }
      catch (error) { try { await unlink(tempPath); } catch {} throw error; }
  }

  async exportRegistry() {
    const operation = this.writeQueue.then(async () => {
      if (!this.loaded) await this.load();
      const document = { version: 1, entries: [...this.entries.values()].sort((a, b) => a.lastOccurrence - b.lastOccurrence) };
      const json = JSON.stringify(document, null, 2);
      if (Buffer.byteLength(json) > this.maxBytes) throw new ToolError("REGISTRY_TOO_LARGE", "Eksport przekracza skonfigurowany limit rozmiaru.");
      return { format: "antlerpaw-bug-dedupe", version: 1, entry_count: document.entries.length, json };
    });
    this.writeQueue = operation.catch(() => {});
    return operation;
  }

  async importRegistry(input, { mode = "merge" } = {}) {
    const operation = this.writeQueue.then(async () => {
      if (!this.loaded) await this.load();
      if (mode !== "merge" && mode !== "replace") throw new ToolError("INVALID_IMPORT_MODE", "Tryb importu musi mieć wartość merge albo replace.");
      if (typeof input !== "string") throw new ToolError("INVALID_IMPORT", "Dane importu muszą być tekstem JSON.");
      const bytes = Buffer.byteLength(input);
      if (bytes > this.maxBytes) throw new ToolError("IMPORT_TOO_LARGE", `Import ma ${bytes} bajtów; limit wynosi ${this.maxBytes}.`, { bytes, max_bytes: this.maxBytes });
      let parsed;
      try { parsed = JSON.parse(input); } catch { throw new ToolError("INVALID_IMPORT_JSON", "Import nie zawiera poprawnego JSON."); }
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) throw new ToolError("INVALID_IMPORT_SCHEMA", "Wymagany schemat: obiekt version=1 oraz tablica entries.");
      if (parsed.entries.length > this.maxEntries) throw new ToolError("IMPORT_TOO_MANY_ENTRIES", `Import zawiera ${parsed.entries.length} wpisów; limit wynosi ${this.maxEntries}.`, { entries: parsed.entries.length, max_entries: this.maxEntries });
      const issues = [];
      const imported = new Map();
      parsed.entries.forEach((entry, index) => {
        const valid = entry && typeof entry === "object" && !Array.isArray(entry) && typeof entry.fingerprint === "string" && entry.fingerprint.length > 0 && Buffer.byteLength(entry.fingerprint) <= 4096 && Number.isSafeInteger(entry.repeatCount) && entry.repeatCount > 0 && Number.isFinite(entry.firstOccurrence) && Number.isFinite(entry.lastOccurrence) && entry.firstOccurrence <= entry.lastOccurrence;
        if (!valid) { issues.push({ indeks: index, powod: "niepoprawne pola wpisu" }); return; }
        imported.set(entry.fingerprint, { fingerprint: entry.fingerprint, repeatCount: entry.repeatCount, firstOccurrence: entry.firstOccurrence, lastOccurrence: entry.lastOccurrence });
      });
      if (issues.length) throw new ToolError("INVALID_IMPORT_ENTRIES", `Import odrzucony: ${issues.length} wpisów ma niepoprawny schemat.`, { raport_pl: { liczba_blednych_wpisow: issues.length, przyklady: issues.slice(0, 20) } });
      const next = mode === "replace" ? new Map() : new Map(this.entries);
      for (const [fingerprint, entry] of imported) {
        const previous = next.get(fingerprint);
        if (!previous || entry.lastOccurrence >= previous.lastOccurrence) next.set(fingerprint, entry);
      }
      const ordered = [...next.values()].sort((a, b) => a.lastOccurrence - b.lastOccurrence).slice(-this.maxEntries);
      const bounded = new Map(ordered.map((entry) => [entry.fingerprint, entry]));
      await this.writeSnapshot(bounded);
      this.entries = bounded;
      return { imported: imported.size, registry_entries: bounded.size, mode, raport_pl: { tryb: mode === "merge" ? "scalono wpisy" : "zastąpiono rejestr", wczytano: imported.size, w_rejestrze: bounded.size, odrzucono: 0 } };
    });
    this.writeQueue = operation.catch(() => {});
    return operation;
  }
}

export class ToolError extends Error {
  constructor(code, message, details = {}) { super(message); this.code = code; this.details = details; }
}
function requireObject(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new ToolError("INVALID_ARGUMENTS", "Tool arguments must be an object.");
}
function knownKeys(args, allowed) {
  for (const key of Object.keys(args)) if (!allowed.includes(key)) throw new ToolError("INVALID_ARGUMENTS", `Unknown argument: ${key}.`);
}

const DAY_MS = 86400000;

function trendDate(value, field) {
  const match = typeof value === "string" && /^(\d{4})-(\d{2})-(\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(value);
  const date = match && new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
  if (!match || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value.slice(0, 10) || !Number.isFinite(Date.parse(value))) {
    throw new ToolError("INVALID_DATE", `Nieprawidłowa data w polu ${field}; podaj datę RRRR-MM-DD lub czas ISO 8601 ze strefą.`);
  }
  return Date.parse(value);
}

export function createBugTrendReport(args = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new ToolError("INVALID_ARGUMENTS", "Argumenty muszą być obiektem.");
  for (const key of Object.keys(args)) if (!["reports", "days", "as_of"].includes(key)) throw new ToolError("INVALID_ARGUMENTS", `Nieznany argument: ${key}.`);
  if (!Array.isArray(args.reports)) throw new ToolError("INVALID_ARGUMENTS", "Pole reports musi być listą zgłoszeń.");
  const days = args.days ?? 14;
  if (!Number.isInteger(days) || days < 1 || days > 366) throw new ToolError("INVALID_ARGUMENTS", "Pole days musi być liczbą całkowitą od 1 do 366.");
  const now = args.as_of === undefined ? Date.now() : trendDate(args.as_of, "as_of");
  const endDay = Math.floor(now / DAY_MS) * DAY_MS;
  const startDay = endDay - (days - 1) * DAY_MS;
  const daily = Array.from({ length: days }, (_, i) => ({ date: new Date(startDay + i * DAY_MS).toISOString().slice(0, 10), created: 0, closed: 0 }));
  const severity = { critical: 0, high: 0, medium: 0, low: 0 };
  const status = { open: 0, closed: 0 };
  const age = { "0-1d": 0, "2-7d": 0, "8-30d": 0, "30d+": 0 };
  let duration = 0, closedWithDate = 0;
  for (const [i, report] of args.reports.entries()) {
    const field = `reports[${i}]`;
    if (!report || typeof report !== "object" || Array.isArray(report)) throw new ToolError("INVALID_ARGUMENTS", `${field} musi być obiektem.`);
    if (typeof report.repo !== "string" || !report.repo.trim()) throw new ToolError("INVALID_ARGUMENTS", `${field}.repo musi być niepustym tekstem.`);
    if (!Object.hasOwn(severity, report.severity)) throw new ToolError("INVALID_ARGUMENTS", `${field}.severity musi mieć wartość critical, high, medium lub low.`);
    if (!Object.hasOwn(status, report.status)) throw new ToolError("INVALID_ARGUMENTS", `${field}.status musi mieć wartość open lub closed.`);
    const created = trendDate(report.created_at, `${field}.created_at`);
    const closed = report.closed_at == null ? null : trendDate(report.closed_at, `${field}.closed_at`);
    if (created > now || (closed !== null && closed > now)) throw new ToolError("INVALID_DATE", `${field}: data nie może wykraczać poza datę raportu.`);
    if (closed !== null && closed < created) throw new ToolError("INVALID_DATE", `${field}: data zamknięcia nie może być wcześniejsza od daty utworzenia.`);
    if (closed !== null && report.status !== "closed") throw new ToolError("INVALID_ARGUMENTS", `${field}: otwarte zgłoszenie nie może mieć daty zamknięcia.`);
    severity[report.severity]++; status[report.status]++;
    const createdIndex = Math.floor(created / DAY_MS) - Math.floor(startDay / DAY_MS);
    if (createdIndex >= 0 && createdIndex < days) daily[createdIndex].created++;
    if (closed !== null) {
      const index = Math.floor(closed / DAY_MS) - Math.floor(startDay / DAY_MS);
      if (index >= 0 && index < days) daily[index].closed++;
      duration += closed - created; closedWithDate++;
    }
    if (report.status === "open") {
      const ageDays = Math.floor((now - created) / DAY_MS);
      age[ageDays <= 1 ? "0-1d" : ageDays <= 7 ? "2-7d" : ageDays <= 30 ? "8-30d" : "30d+"]++;
    }
  }
  const report = { as_of: new Date(now).toISOString(), window_days: days, daily, total: args.reports.length, severity, status, open_age: age, average_close_hours: closedWithDate ? Math.round(duration / closedWithDate / 3600000 * 100) / 100 : null, closed_with_date: closedWithDate };
  const rows = daily.map(day => `| ${day.date} | ${day.created} | ${day.closed} |`).join("\n");
  const counts = object => Object.entries(object).map(([key, value]) => `- ${key}: ${value}`).join("\n");
  const markdown = `# Raport trendu zgłoszeń\n\nOkno: ${days} dni UTC; stan na ${report.as_of}. Wszystkie zgłoszenia: ${report.total}.\n\n| Dzień UTC | Utworzone | Zamknięte |\n| --- | ---: | ---: |\n${rows}\n\n## Severity\n${counts(severity)}\n\n## Status\n${counts(status)}\n\n## Wiek otwartych zgłoszeń\n${counts(age)}\n\nŚredni czas zamknięcia: ${report.average_close_hours === null ? "brak danych" : `${report.average_close_hours} godz.`} (liczba zgłoszeń: ${closedWithDate}).`;
  return { markdown, report };
}

export function aggregateBugLabels(reports, pairLimit = 20) {
  if (!Array.isArray(reports)) throw new TypeError("reports must be an array.");
  if (!Number.isInteger(pairLimit) || pairLimit < 1 || pairLimit > 100) throw new TypeError("pairLimit must be an integer from 1 to 100.");
  const counts = new Map();
  const pairs = new Map();
  let unlabeledCount = 0;
  for (const report of reports) {
    const labels = [...new Set(report.labels ?? [])].sort();
    if (!labels.length) unlabeledCount++;
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
    for (let i = 0; i < labels.length; i++) {
      for (let j = i + 1; j < labels.length; j++) {
        const key = JSON.stringify([labels[i], labels[j]]);
        pairs.set(key, (pairs.get(key) ?? 0) + 1);
      }
    }
  }
  const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  return {
    report_count: reports.length,
    unlabeled_count: unlabeledCount,
    labels: [...counts].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || compareText(a.label, b.label)),
    pairs: [...pairs].map(([key, count]) => ({ labels: JSON.parse(key), count })).sort((a, b) => b.count - a.count || compareText(a.labels[0], b.labels[0]) || compareText(a.labels[1], b.labels[1])).slice(0, pairLimit),
  };
}

const TOOLS = [
  {
    name: "search_bug_reports",
    description: "Search issue titles and bodies for a phrase across the configured repositories, ordered by GitHub relevance. Supports pex i senis.",
    inputSchema: { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 200 }, repo: { type: "string" }, state: { type: "string", enum: ["open", "closed", "all"], default: "all" }, limit: { type: "integer", minimum: 1, maximum: 100, default: 20 } }, required: ["query"], additionalProperties: false },
  },
  {
    name: "bug_label_report",
    description: "Count labels, top co-occurring label pairs and unlabeled issues on the fetched page per repository.",
    inputSchema: { type: "object", properties: { repo: { type: "string" }, state: { type: "string", enum: ["open", "closed", "all"] }, limit: { type: "number" }, page: { type: "integer", minimum: 1 }, pair_limit: { type: "integer", minimum: 1, maximum: 100, default: 20 } }, additionalProperties: false },
  },
  {
    name: "bug_stale_report",
    description: "Report open issues with no activity for at least days, ordered by oldest activity. Results and summary cover the fetched page per repository.",
    inputSchema: { type: "object", properties: { days: { type: "integer", minimum: 1, maximum: 366, default: 14 }, repo: { type: "string" }, severity: { type: "string", enum: ["critical", "high", "medium", "low"] }, limit: { type: "number" }, page: { type: "integer", minimum: 1 } } },
  },
  {
    name: "bug_trend_report",
    description: "Raport trendu zgłoszeń dla przepływu pex i senis: dni UTC, severity, status, wiek i czas zamknięcia.",
    inputSchema: { type: "object", properties: { reports: { type: "array", items: { type: "object", properties: { created_at: { type: "string" }, closed_at: { type: ["string", "null"] }, severity: { type: "string", enum: ["critical", "high", "medium", "low"] }, status: { type: "string", enum: ["open", "closed"] }, repo: { type: "string" } }, required: ["created_at", "severity", "status", "repo"] } }, days: { type: "integer", minimum: 1, maximum: 366, default: 14 }, as_of: { type: "string" } }, required: ["reports"] },
  },
  {
    name: "list_bug_reports",
    description:
      "List bug reports from Antler & Paw game repos. Defaults to antlerpaw/bug-reports, antlerpaw/snake-3d and antlerpaw/puppygirl-vs-jelenie. Snake ladybug reports land in bug-reports, Puppygirl ladybug reports go by email to the herd inbox, and players may also open issues directly in the game repos, so check all three.",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          description: "Single repo as owner/name. Omit to check all default repos.",
        },
        state: {
          type: "string",
          enum: ["open", "closed", "all"],
          description: "Issue state filter. Default open.",
        },
        label: {
          type: "string",
          description: "Only issues with this label, for example mobile, blocker or triage.",
        },
        limit: {
          type: "number",
          description: "GitHub results per repo page. Default 20, max 100; pull requests are excluded.",
        },
        page: { type: "integer", minimum: 1, description: "GitHub page number per repository. Default 1." },
      },
    },
  },
  {
    name: "get_bug_report",
    description: "Get one bug report with body, labels and comments.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repo as owner/name." },
        number: { type: "number", description: "Issue number." },
      },
      required: ["repo", "number"],
    },
  },
  {
    name: "triage_bug_report",
    description:
      "Triage one bug report: add labels and/or post a comment. Writes go through the gh CLI and need gh auth. Without gh auth, returns the exact commands to run instead.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repo as owner/name." },
        number: { type: "number", description: "Issue number." },
        labels: {
          type: "array",
          items: { type: "string" },
          description: "Labels to add, for example snake, mobile, blocker.",
        },
        comment: {
          type: "string",
          description: "Comment to post on the report.",
        },
      },
      required: ["repo", "number"],
    },
  },
  {
    name: "export_dedupe_registry",
    description: "Eksportuj lokalny rejestr deduplikacji jako przenośny JSON v1. Wymaga file_path do pliku rejestru.",
    inputSchema: { type: "object", properties: { file_path: { type: "string" }, max_entries: { type: "number" }, max_bytes: { type: "number" } }, required: ["file_path"] },
  },
  {
    name: "bug_queue_report",
    description: "Create an actionable queue report across configured repositories with priority, duplicates, age, severity-based SLA status and totals. Default targets: critical 4h, high 24h, medium 72h, low 168h.",
    inputSchema: { type: "object", properties: { repo: { type: "string" }, state: { type: "string", enum: ["open", "closed", "all"] }, label: { type: "string" }, limit: { type: "number" }, page: { type: "integer", minimum: 1 }, sla_hours: { type: "object", properties: { critical: { type: "number" }, high: { type: "number" }, medium: { type: "number" }, low: { type: "number" } } } } },
  },
  {
    name: "import_dedupe_registry",
    description: "Zaimportuj JSON rejestru deduplikacji v1 z walidacją schematu i limitów; zwraca raport po polsku.",
    inputSchema: { type: "object", properties: { file_path: { type: "string" }, json: { type: "string" }, mode: { type: "string", enum: ["merge", "replace"] }, max_entries: { type: "number" }, max_bytes: { type: "number" } }, required: ["file_path", "json"] },
  },
];

function checkRepo(repo) {
  if (typeof repo !== "string" || !ALLOWED_REPOS.has(repo)) throw new ToolError("INVALID_REPO", "repo must be one of the configured Antler & Paw repositories.", { allowed: [...ALLOWED_REPOS] });
  return repo;
}

function issueNumber(number) {
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) throw new ToolError("INVALID_ISSUE_NUMBER", "number must be a positive integer.");
  return number;
}
function validLabel(label) {
  if (typeof label !== "string" || label.length < 1 || label.length > MAX_LABEL_LENGTH || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(label)) throw new ToolError("INVALID_LABEL", `Labels must be 1-${MAX_LABEL_LENGTH} characters and use letters, numbers, spaces, '.', '_' or '-'.`);
  return label;
}
function cleanComment(comment) {
  if (typeof comment !== "string") throw new ToolError("INVALID_COMMENT", "comment must be a string.");
  const cleaned = comment.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "").trim();
  if (cleaned.length > MAX_COMMENT_LENGTH) throw new ToolError("COMMENT_TOO_LONG", `comment must be at most ${MAX_COMMENT_LENGTH} characters.`);
  return cleaned;
}
export function clampLimit(limit) {
  if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit))) throw new ToolError("INVALID_LIMIT", "limit must be a finite number.");
  return limit === undefined ? 20 : Math.min(Math.max(Math.trunc(limit), 1), 100);
}
export function parseRateLimit(res, now = Date.now()) {
  const raw = res.headers?.get?.("retry-after");
  let seconds = null;
  if (raw != null && raw !== "") {
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric >= 0) seconds = Math.ceil(numeric);
    else { const date = Date.parse(raw); if (Number.isFinite(date)) seconds = Math.max(0, Math.ceil((date - now) / 1000)); }
  }
  if (seconds === null) {
    const reset = Number(res.headers?.get?.("x-ratelimit-reset"));
    if (Number.isFinite(reset) && reset > 0) seconds = Math.max(0, Math.ceil(reset - now / 1000));
  }
  return seconds;
}

export async function ghApi(path, fetchImpl = fetch) {
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "antlerpaw-bug-mcp",
  };
  if (process.env.GITHUB_TOKEN) {
    headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  let res;
  try { res = await fetchImpl(`https://api.github.com${path}`, { headers }); }
  catch { throw new ToolError("NETWORK_ERROR", "Could not reach the GitHub API. Check network connectivity and try again."); }
  if (!res.ok) {
    if (res.status === 403 || res.status === 429) throw new ToolError("RATE_LIMITED", "GitHub API rate limit or access restriction reached.", { status: res.status, retry_after_seconds: parseRateLimit(res) });
    throw new ToolError("GITHUB_API_ERROR", `GitHub API request failed with status ${res.status}.`, { status: res.status });
  }
  try { return await res.json(); } catch { throw new ToolError("GITHUB_API_ERROR", "GitHub API returned invalid JSON."); }
}

function slimIssue(repo, issue) {
  const report = { title: issue.title, body: issue.body || "" };
  return {
    repo,
    number: issue.number,
    title: issue.title,
    severity: classifySeverity(report),
    state: issue.state,
    labels: (issue.labels || []).map((l) => l.name),
    author: issue.user ? issue.user.login : null,
    comments: issue.comments,
    created_at: issue.created_at,
    updated_at: issue.updated_at,
    url: issue.html_url,
  };
}

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };
const SEVERITY_SCORE = { critical: 70, high: 50, medium: 30, low: 10 };
const ESCALATION_THRESHOLDS = Object.freeze({ urgent: 75, priority: 45 });
export const DEFAULT_SLA_HOURS = Object.freeze({ critical: 4, high: 24, medium: 72, low: 168 });

export function scoreBugReport(report = {}, { duplicateCount = report.duplicate_count ?? 1 } = {}) {
  if (!Number.isSafeInteger(duplicateCount) || duplicateCount < 1) throw new TypeError("duplicateCount must be a positive safe integer.");
  const severity = SEVERITY_SCORE[report.severity] === undefined ? classifySeverity(report) : report.severity;
  const labels = new Set((Array.isArray(report.labels) ? report.labels : []).map((label) => String(typeof label === "string" ? label : label?.name ?? "").toLowerCase()));
  const factors = [
    { name: "severity", points: SEVERITY_SCORE[severity], detail: `${severity} report` },
  ];
  if (labels.has("blocker")) factors.push({ name: "blocker_label", points: 20, detail: "blocker label" });
  if (labels.has("mobile")) factors.push({ name: "mobile_label", points: 10, detail: "mobile impact" });
  if (duplicateCount > 1) {
    const points = Math.min(15, (duplicateCount - 1) * 5);
    factors.push({ name: "duplicate_reports", points, detail: `${duplicateCount} matching reports` });
  }
  const score = Math.min(100, factors.reduce((sum, factor) => sum + factor.points, 0));
  const escalation = score >= ESCALATION_THRESHOLDS.urgent ? "urgent" : score >= ESCALATION_THRESHOLDS.priority ? "priority" : "normal";
  return { score, escalation, factors, thresholds: { ...ESCALATION_THRESHOLDS } };
}

// Collapse equivalent reports across the configured repositories while keeping
// every issue addressable, then put the highest-risk group representatives first.
export function prioritizeBugReports(reports) {
  const groups = new Map();
  for (const report of reports) {
    const fingerprint = bugFingerprint({ title: report.title, body: report.body ?? "" });
    if (!fingerprint) continue;
    const group = groups.get(fingerprint) ?? [];
    group.push(report);
    groups.set(fingerprint, group);
  }
  const annotated = [];
  for (const group of groups.values()) {
    group.sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) || a.repo.localeCompare(b.repo) || a.number - b.number);
    const primary = group[0];
    for (const report of group) {
      annotated.push({
        ...report,
        duplicate_of: report === primary ? null : { repo: primary.repo, number: primary.number },
        duplicate_count: group.length,
        priority: scoreBugReport(report, { duplicateCount: group.length }),
      });
    }
  }
  annotated.sort((a, b) => b.priority.score - a.priority.score || SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || (a.duplicate_of ? 1 : 0) - (b.duplicate_of ? 1 : 0) || String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")));
  return annotated;
}

// Add actionable age and SLA signals to the prioritized cross-repository queue.
export function createBugQueueReport(reports, { now = Date.now(), slaHours = DEFAULT_SLA_HOURS, state = "open", errors = [] } = {}) {
  if (!Number.isFinite(now)) throw new TypeError("now must be a finite timestamp.");
  if (!slaHours || typeof slaHours !== "object" || Array.isArray(slaHours)) throw new TypeError("slaHours must be a severity-to-hours object.");
  for (const severity of Object.keys(DEFAULT_SLA_HOURS)) {
    if (!Number.isFinite(slaHours[severity]) || slaHours[severity] < 0) throw new TypeError(`SLA for ${severity} must be a non-negative finite number.`);
  }
  if (!Array.isArray(reports)) throw new TypeError("reports must be an array.");
  const queue = prioritizeBugReports(reports).map((report) => {
    const severity = report.severity ?? classifySeverity(report);
    const created = Date.parse(report.created_at);
    const ageHours = Number.isFinite(created) ? Math.max(0, (now - created) / 3_600_000) : null;
    const targetHours = slaHours[severity] ?? slaHours.low;
    const dueAt = Number.isFinite(created) ? new Date(created + targetHours * 3_600_000).toISOString() : null;
    const slaStatus = ageHours === null ? "unknown" : ageHours > targetHours ? "overdue" : "within_sla";
    return { ...report, severity, age_hours: ageHours === null ? null : Math.round(ageHours * 10) / 10, sla_target_hours: targetHours, sla_due_at: dueAt, sla_status: slaStatus };
  });
  const unique = queue.filter((report) => !report.duplicate_of);
  const bySeverity = Object.fromEntries(Object.keys(DEFAULT_SLA_HOURS).map((severity) => [severity, unique.filter((report) => report.severity === severity).length]));
  return {
    generated_at: new Date(now).toISOString(), state,
    summary: { report_count: queue.length, unique_count: unique.length, duplicate_count: queue.length - unique.length,
      overdue_count: unique.filter((report) => report.sla_status === "overdue").length,
      unknown_age_count: unique.filter((report) => report.sla_status === "unknown").length,
      urgent_count: unique.filter((report) => report.priority.escalation === "urgent").length,
      priority_count: unique.filter((report) => report.priority.escalation === "priority").length, by_severity: bySeverity },
    sla_hours: { ...slaHours }, reports: queue, errors,
  };
}

async function fetchBugReports(args = {}) {
  requireObject(args); knownKeys(args, ["repo", "state", "label", "limit", "page"]);
  const repos = args.repo ? [checkRepo(args.repo)] : DEFAULT_REPOS;
  const state = args.state === undefined ? "open" : args.state;
  if (!["open", "closed", "all"].includes(state)) throw new ToolError("INVALID_STATE", "state must be open, closed, or all.");
  if (args.label !== undefined) validLabel(args.label);
  const limit = clampLimit(args.limit);
  const page = args.page === undefined ? 1 : args.page;
  if (!Number.isSafeInteger(page) || page < 1 || page >= Number.MAX_SAFE_INTEGER) throw new ToolError("INVALID_PAGE", "page must be a positive safe integer below the maximum safe integer.");
  const reports = [];
  const errors = [];
  const pagination = {};
  for (const repo of repos) {
    const params = new URLSearchParams({
      state,
      per_page: String(limit),
      page: String(page),
      sort: "updated",
      direction: "desc",
    });
    if (args.label) params.set("labels", args.label);
    try {
      const issues = await ghApi(`/repos/${repo}/issues?${params}`);
      pagination[repo] = { page, per_page: limit, next_page: issues.length === limit ? page + 1 : null };
      for (const issue of issues) {
        if (issue.pull_request) continue;
        reports.push(slimIssue(repo, issue));
      }
    } catch (err) {
      errors.push({ repo, error: String(err.message || err) });
    }
  }
  return { reports, errors, pagination };
}

async function listBugReports(args = {}) {
  const { reports, errors, pagination } = await fetchBugReports(args);
  const prioritized = prioritizeBugReports(reports);
  return { count: prioritized.length, unique_count: new Set(prioritized.filter((report) => !report.duplicate_of).map((report) => `${report.repo}#${report.number}`)).size, reports: prioritized, errors, pagination };
}

async function searchBugReports(args = {}) {
  requireObject(args); knownKeys(args, ["query", "repo", "state", "limit"]);
  if (typeof args.query !== "string" || args.query.length > 200 || !/^[\p{L}\p{N}\p{M}\s.,!?'-]+$/u.test(args.query) || !/[\p{L}\p{N}]/u.test(args.query)) {
    throw new ToolError("INVALID_QUERY", "query must contain letters or numbers, use only text punctuation, and be at most 200 characters.");
  }
  const query = args.query.trim().replace(/\s+/gu, " ");
  const repos = args.repo === undefined ? DEFAULT_REPOS : [checkRepo(args.repo)];
  const state = args.state === undefined ? "all" : args.state;
  if (!["open", "closed", "all"].includes(state)) throw new ToolError("INVALID_STATE", "state must be open, closed, or all.");
  const limit = args.limit === undefined ? 20 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ToolError("INVALID_LIMIT", "limit must be an integer from 1 to 100.");
  const qualifiers = [`"${query}"`, "in:title,body", "is:issue", ...repos.map(repo => `repo:${repo}`)];
  if (state !== "all") qualifiers.push(`is:${state}`);
  const params = new URLSearchParams({ q: qualifiers.join(" "), per_page: String(limit) });
  const result = await ghApi(`/search/issues?${params}`);
  if (!result || !Array.isArray(result.items) || !Number.isSafeInteger(result.total_count) || typeof result.incomplete_results !== "boolean") throw new ToolError("GITHUB_API_ERROR", "GitHub API returned an invalid search response.");
  const reports = result.items.slice(0, limit).map(issue => {
    const repo = typeof issue.repository_url === "string" ? issue.repository_url.replace(/^https:\/\/api\.github\.com\/repos\//, "") : "";
    if (!repos.includes(repo) || issue.pull_request) throw new ToolError("GITHUB_API_ERROR", "GitHub API returned an unexpected search result.");
    const { author, ...report } = slimIssue(repo, issue);
    return report;
  });
  return { query, state, count: reports.length, total_count: result.total_count, incomplete_results: result.incomplete_results, reports };
}

async function getBugReport(args = {}) {
  requireObject(args); knownKeys(args, ["repo", "number"]);
  const repo = checkRepo(args.repo);
  const number = issueNumber(args.number);
  const issue = await ghApi(`/repos/${repo}/issues/${number}`);
  const comments = await ghApi(`/repos/${repo}/issues/${number}/comments?per_page=50`);
  return {
    ...slimIssue(repo, issue),
    body: issue.body || "",
    comment_list: comments.map((c) => ({
      author: c.user ? c.user.login : null,
      created_at: c.created_at,
      body: c.body || "",
      url: c.html_url,
    })),
  };
}

async function bugQueueReport(args = {}) {
  requireObject(args); knownKeys(args, ["repo", "state", "label", "limit", "page", "sla_hours"]);
  const suppliedSla = args.sla_hours ?? {};
  if (!suppliedSla || typeof suppliedSla !== "object" || Array.isArray(suppliedSla)) throw new ToolError("INVALID_SLA", "sla_hours must be an object.");
  for (const key of Object.keys(suppliedSla)) if (!Object.hasOwn(DEFAULT_SLA_HOURS, key)) throw new ToolError("INVALID_SLA", `Unknown SLA severity: ${key}.`);
  const slaHours = { ...DEFAULT_SLA_HOURS, ...suppliedSla };
  const listed = await listBugReports({ repo: args.repo, state: args.state, label: args.label, limit: args.limit, page: args.page });
  try { return { ...createBugQueueReport(listed.reports, { slaHours, state: args.state ?? "open", errors: listed.errors }), pagination: listed.pagination }; }
  catch (error) { if (error instanceof TypeError) throw new ToolError("INVALID_SLA", error.message); throw error; }
}

async function bugLabelReport(args = {}) {
  requireObject(args); knownKeys(args, ["repo", "state", "limit", "page", "pair_limit"]);
  if (args.repo !== undefined) checkRepo(args.repo);
  const pairLimit = args.pair_limit === undefined ? 20 : args.pair_limit;
  if (!Number.isInteger(pairLimit) || pairLimit < 1 || pairLimit > 100) throw new ToolError("INVALID_ARGUMENTS", "pair_limit must be an integer from 1 to 100.");
  const listed = await fetchBugReports({ repo: args.repo, state: args.state, limit: args.limit, page: args.page });
  return { ...aggregateBugLabels(listed.reports, pairLimit), errors: listed.errors, pagination: listed.pagination };
}

async function bugStaleReport(args = {}) {
  requireObject(args); knownKeys(args, ["days", "repo", "severity", "limit", "page"]);
  const days = args.days === undefined ? 14 : args.days;
  if (!Number.isInteger(days) || days < 1 || days > 366) throw new ToolError("INVALID_ARGUMENTS", "days must be an integer from 1 to 366.");
  if (args.repo !== undefined) checkRepo(args.repo);
  if (args.severity !== undefined && !Object.hasOwn(SEVERITY_ORDER, args.severity)) throw new ToolError("INVALID_ARGUMENTS", "severity must be critical, high, medium, or low.");
  const now = Date.now();
  const listed = await listBugReports({ repo: args.repo, limit: args.limit, page: args.page });
  const candidates = listed.reports.filter(report => args.severity === undefined || report.severity === args.severity);
  const reports = [];
  let unknownActivity = 0;
  for (const { author, ...report } of candidates) {
    const activity = typeof report.updated_at === "string" && report.updated_at.trim() ? Date.parse(report.updated_at) : NaN;
    if (!Number.isFinite(activity)) { unknownActivity++; continue; }
    if (activity <= now - days * DAY_MS) reports.push({ ...report, inactive_days: Math.floor((now - activity) / DAY_MS) });
  }
  reports.sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.repo.localeCompare(b.repo) || a.number - b.number);
  return { as_of: new Date(now).toISOString(), days, summary: { count: reports.length, oldest: reports[0] ?? null, unknown_activity_count: unknownActivity }, reports, errors: listed.errors, pagination: listed.pagination };
}

async function ghCli(args) {
  const { stdout } = await execFileAsync("gh", args, { timeout: 30000 });
  return stdout.trim();
}

async function triageBugReport(args = {}) {
  requireObject(args); knownKeys(args, ["repo", "number", "labels", "comment"]);
  const repo = checkRepo(args.repo);
  const number = String(issueNumber(args.number));
  if (args.labels !== undefined && !Array.isArray(args.labels)) throw new ToolError("INVALID_LABELS", "labels must be an array of strings.");
  const labels = (args.labels || []).map(validLabel);
  const comment = args.comment === undefined ? "" : cleanComment(args.comment);
  if (!labels.length && !comment) {
    throw new Error("Give labels and/or a comment to triage with.");
  }
  const commands = [];
  if (labels.length) {
    commands.push([
      "issue", "edit", number, "--repo", repo,
      "--add-label", labels.join(","),
    ]);
  }
  if (comment) {
    commands.push([
      "issue", "comment", number, "--repo", repo, "--body", comment,
    ]);
  }
  try {
    await ghCli(["auth", "status"]);
  } catch {
    return {
      done: false,
      reason: "gh CLI is not authenticated here, so nothing was written.",
      run_these: commands.map((c) => `gh ${c.map((p) => JSON.stringify(p)).join(" ")}`),
    };
  }
  const output = [];
  for (const cmd of commands) {
    try { output.push(await ghCli(cmd)); }
    catch { throw new ToolError("TRIAGE_WRITE_FAILED", "GitHub CLI could not complete the triage write.", { repo, number: Number(number) }); }
  }
  return { done: true, repo, number: Number(number), labels, comment_posted: Boolean(comment), output };
}

function registryForTool(args) {
  requireObject(args);
  if (typeof args.file_path !== "string" || !args.file_path) throw new ToolError("INVALID_ARGUMENTS", "file_path musi być niepustym tekstem.");
  const maxEntries = args.max_entries === undefined ? 10000 : args.max_entries;
  const maxBytes = args.max_bytes === undefined ? 5 * 1024 * 1024 : args.max_bytes;
  return new PersistentBugRegistry({ filePath: args.file_path, maxEntries, maxBytes });
}
async function exportDedupeRegistry(args = {}) {
  knownKeys(args, ["file_path", "max_entries", "max_bytes"]);
  return registryForTool(args).exportRegistry();
}
async function importDedupeRegistry(args = {}) {
  knownKeys(args, ["file_path", "json", "mode", "max_entries", "max_bytes"]);
  if (typeof args.json !== "string") throw new ToolError("INVALID_ARGUMENTS", "json musi być tekstem.");
  return registryForTool(args).importRegistry(args.json, { mode: args.mode ?? "merge" });
}

const HANDLERS = {
  search_bug_reports: searchBugReports,
  list_bug_reports: listBugReports,
  get_bug_report: getBugReport,
  bug_queue_report: bugQueueReport,
  bug_stale_report: bugStaleReport,
  bug_label_report: bugLabelReport,
  bug_trend_report: createBugTrendReport,
  triage_bug_report: triageBugReport,
  export_dedupe_registry: exportDedupeRegistry,
  import_dedupe_registry: importDedupeRegistry,
};
export const handlers = HANDLERS;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

export async function handleMessage(msg, sendFn = send) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    if (method === "initialize") {
      sendFn({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "antlerpaw-bug-mcp", version: "0.1.0" },
        },
      });
    } else if (method === "notifications/initialized" || method === "notifications/cancelled") {
      // No reply for notifications.
    } else if (method === "ping") {
      sendFn({ jsonrpc: "2.0", id, result: {} });
    } else if (method === "tools/list") {
      sendFn({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      const name = params && params.name;
      const handler = HANDLERS[name];
      if (!handler) throw new Error(`Unknown tool: ${name}`);
      const result = await handler((params && params.arguments) || {});
      sendFn({
        jsonrpc: "2.0",
        id,
        result: {
          content: name === "bug_trend_report" ? [{ type: "text", text: result.markdown }, { type: "text", text: JSON.stringify(result.report, null, 2) }] : [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
        },
      });
    } else if (isRequest) {
      sendFn({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (method === "tools/call") {
      sendFn({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code: err.code || "INTERNAL_ERROR", message: err.message || String(err), details: err.details || {} }) }],
          structuredContent: { error: { code: err.code || "INTERNAL_ERROR", message: err.message || String(err), details: err.details || {} } },
        },
      });
    } else if (isRequest) {
      sendFn({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: String(err.message || err) },
      });
    }
  }
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  handleMessage(msg);
});
}
