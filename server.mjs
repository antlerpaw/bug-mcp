#!/usr/bin/env node
// Antler & Paw bug reports MCP server.
// Zero dependencies. MCP over stdio, JSON-RPC 2.0, newline delimited.
// Reads use the public GitHub API. Writes go through the gh CLI,
// so no tokens live in this code or config.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import readline from "node:readline";

const execFileAsync = promisify(execFile);

const DEFAULT_REPOS = [
  "antlerpaw/bug-reports",
  "antlerpaw/snake-3d",
  "antlerpaw/puppygirl-vs-jelenie",
];

const TOOLS = [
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
          description: "Max reports per repo. Default 20, max 100.",
        },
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
];

function checkRepo(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || "")) {
    throw new Error(`Bad repo name: ${repo}. Expected owner/name.`);
  }
  return repo;
}

async function ghApi(path) {
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "antlerpaw-bug-mcp",
  };
  if (process.env.GITHUB_TOKEN) {
    headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const res = await fetch(`https://api.github.com${path}`, { headers });
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status} for ${path}: ${await res.text()}`);
  }
  return res.json();
}

function slimIssue(repo, issue) {
  return {
    repo,
    number: issue.number,
    title: issue.title,
    state: issue.state,
    labels: (issue.labels || []).map((l) => l.name),
    author: issue.user ? issue.user.login : null,
    comments: issue.comments,
    created_at: issue.created_at,
    updated_at: issue.updated_at,
    url: issue.html_url,
  };
}

async function listBugReports(args = {}) {
  const repos = args.repo ? [checkRepo(args.repo)] : DEFAULT_REPOS;
  const state = args.state || "open";
  const limit = Math.min(Math.max(args.limit || 20, 1), 100);
  const reports = [];
  const errors = [];
  for (const repo of repos) {
    const params = new URLSearchParams({
      state,
      per_page: String(limit),
      sort: "updated",
      direction: "desc",
    });
    if (args.label) params.set("labels", args.label);
    try {
      const issues = await ghApi(`/repos/${repo}/issues?${params}`);
      for (const issue of issues) {
        if (issue.pull_request) continue;
        reports.push(slimIssue(repo, issue));
      }
    } catch (err) {
      errors.push({ repo, error: String(err.message || err) });
    }
  }
  reports.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
  return { count: reports.length, reports, errors };
}

async function getBugReport(args = {}) {
  const repo = checkRepo(args.repo);
  const number = Number(args.number);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error("number must be a positive integer.");
  }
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

async function ghCli(args) {
  const { stdout } = await execFileAsync("gh", args, { timeout: 30000 });
  return stdout.trim();
}

async function triageBugReport(args = {}) {
  const repo = checkRepo(args.repo);
  const number = String(Number(args.number));
  const labels = Array.isArray(args.labels) ? args.labels.filter(Boolean) : [];
  const comment = typeof args.comment === "string" ? args.comment.trim() : "";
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
    output.push(await ghCli(cmd));
  }
  return { done: true, repo, number: Number(number), labels, comment_posted: Boolean(comment), output };
}

const HANDLERS = {
  list_bug_reports: listBugReports,
  get_bug_report: getBugReport,
  triage_bug_report: triageBugReport,
};

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    if (method === "initialize") {
      send({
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
      send({ jsonrpc: "2.0", id, result: {} });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      const name = params && params.name;
      const handler = HANDLERS[name];
      if (!handler) throw new Error(`Unknown tool: ${name}`);
      const result = await handler((params && params.arguments) || {});
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
        },
      });
    } else if (isRequest) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (method === "tools/call") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: String(err.message || err) }],
        },
      });
    } else if (isRequest) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: String(err.message || err) },
      });
    }
  }
}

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
  handle(msg);
});
