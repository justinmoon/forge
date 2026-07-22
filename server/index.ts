import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
// @ts-ignore plain .mjs module shared with the forge scripts
import { buildChatPrompt, parseCodexEvents } from "../bin/review-lib.mjs";
import type { ChatMessageView, ReviewArtifact } from "./review-page.ts";
import { chatFileFor, renderReviewSections, reviewPageScript } from "./review-page.ts";

// Review UI for the Jiggy forge. Reads the forge's flat
// state files; write paths are the merge button (same forge-merge gate as
// the CLI) and the review chat. Chat is stateless: each message runs codex
// in a throwaway microVM (forge-codex-vm) with the review, the diff, and
// the persisted transcript as context — codex runs only in a microVM.
// Loopback-only; the compute host owns ingress.
const PORT = Number(process.env.PORT || 3012);
const FORGE_DIR = process.env.FORGE_DIR || path.join(os.homedir(), "forge");
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FORGE_BIN = path.resolve(HERE, "../bin");
// Same override seam as forge-review.mjs: tests point this at a stub.
const FORGE_CODEX_VM = process.env.FORGE_CODEX_VM || path.join(FORGE_BIN, "forge-codex-vm");
// VM boot (possibly queued behind another boot) + guest clone + codex.
const CHAT_TIMEOUT_MS = 300_000;

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use("/assets/diff2html", express.static(path.resolve(HERE, "../node_modules/diff2html/bundles")));

interface BranchState {
  key: string;
  branch: string;
  sha: string;
  status: string;
  log: string;
  updated: number;
}

const SAFE_KEY = /^[A-Za-z0-9_.-]+$/;

function parseState(key: string, text: string): BranchState {
  const field = (name: string) => text.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1] || "";
  return {
    key,
    branch: field("branch") || key,
    sha: field("sha"),
    status: field("status"),
    log: field("log"),
    updated: Number(field("updated")) || 0,
  };
}

async function listStates(): Promise<BranchState[]> {
  let files: string[] = [];
  try {
    files = (await readdir(path.join(FORGE_DIR, "state"))).filter((f) => f.endsWith(".state"));
  } catch {
    return [];
  }
  const states = await Promise.all(
    files.map(async (file) => {
      const text = await readFile(path.join(FORGE_DIR, "state", file), "utf8").catch(() => "");
      return parseState(file.replace(/\.state$/, ""), text);
    }),
  );
  return states.sort((a, b) => b.updated - a.updated);
}

async function readState(key: string): Promise<BranchState | null> {
  if (!SAFE_KEY.test(key)) return null;
  try {
    const text = await readFile(path.join(FORGE_DIR, "state", `${key}.state`), "utf8");
    return parseState(key, text);
  } catch {
    return null;
  }
}

async function readReview(key: string): Promise<ReviewArtifact | null> {
  try {
    const text = await readFile(path.join(FORGE_DIR, "reviews", `${key}.json`), "utf8");
    const artifact = JSON.parse(text) as ReviewArtifact;
    return artifact?.review?.steps?.length ? artifact : null;
  } catch {
    return null;
  }
}

async function readChat(key: string, sha: string): Promise<ChatMessageView[]> {
  try {
    const text = await readFile(path.join(FORGE_DIR, "chats", chatFileFor(key, sha)), "utf8");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ChatMessageView);
  } catch {
    return [];
  }
}

function markdownHtml(markdown: string): string {
  return renderToStaticMarkup(React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, markdown));
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function age(updated: number): string {
  if (!updated) return "";
  const minutes = Math.round((Date.now() / 1000 - updated) / 60);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

const STATUS_COLOR: Record<string, string> = {
  pass: "#2da44e",
  fail: "#cf222e",
  error: "#cf222e",
  running: "#bf8700",
  superseded: "#6e7781",
};

function statusBadge(status: string): string {
  const color = STATUS_COLOR[status] || "#6e7781";
  return `<span style="color:${color};font-weight:600">${escapeHtml(status)}</span>`;
}

function page(title: string, body: string, { refresh = 0, withReviewAssets = false } = {}): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ""}
<title>${escapeHtml(title)}</title>
${withReviewAssets ? `<link rel="stylesheet" href="/assets/diff2html/css/diff2html.min.css">` : ""}
<style>
  body { font-family: ui-sans-serif, system-ui, sans-serif; max-width: 64rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; color: #1f2328; }
  @media (prefers-color-scheme: dark) { body { background: #0d1117; color: #e6edf3; } a { color: #58a6ff; } pre { background: #161b22 !important; } th, td { border-color: #30363d !important; } .step, .chat, .risk { border-color: #30363d !important; } .chat-msg.user { background: #1c2431 !important; } .chat-msg.assistant { background: #161b22 !important; } .chat textarea, button.subtle { border-color: #30363d !important; } }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 0.4rem 0.75rem; border-bottom: 1px solid #d0d7de; }
  pre { background: #f6f8fa; padding: 0.75rem; overflow-x: auto; font-size: 0.85rem; border-radius: 6px; }
  code { font-size: 0.9em; }
  button { background: #2da44e; color: white; border: 0; padding: 0.5rem 1rem; border-radius: 6px; font-size: 1rem; cursor: pointer; }
  button.subtle { background: transparent; color: inherit; border: 1px solid #d0d7de; padding: 0.25rem 0.7rem; font-size: 0.9rem; }
  button:disabled { opacity: 0.5; cursor: default; }
  .muted { color: #6e7781; }
  h1 a { color: inherit; text-decoration: none; }
  .step { border: 1px solid #d0d7de; border-radius: 8px; padding: 0.25rem 1rem 0.75rem; }
  .step-nav { display: flex; align-items: center; gap: 0.75rem; margin: 0.75rem 0; }
  .files code { margin-right: 0.5rem; }
  .snippet .add { color: #1a7f37; }
  .snippet .del { color: #cf222e; }
  .snippet .hunk { color: #6e7781; }
  @media (prefers-color-scheme: dark) { .snippet .add { color: #3fb950; } .snippet .del { color: #f85149; } }
  .risk { border-left: 3px solid #bf8700; padding: 0.2rem 0.75rem; margin: 0.5rem 0; }
  .risk p { margin: 0.25rem 0; }
  .chat { border: 1px solid #d0d7de; border-radius: 8px; padding: 0.75rem 1rem; }
  .chat-msg { border-radius: 8px; padding: 0.5rem 0.75rem; margin: 0.5rem 0; white-space: pre-wrap; }
  .chat-msg.user { background: #ddf4ff; }
  .chat-msg.assistant { background: #f6f8fa; }
  .chat form { display: flex; gap: 0.5rem; margin-top: 0.75rem; }
  .chat textarea { flex: 1; min-height: 3rem; font: inherit; padding: 0.5rem; border-radius: 6px; border: 1px solid #d0d7de; background: transparent; color: inherit; }
  .d2h-wrapper { font-size: 0.85rem; }
</style></head><body>
<h1><a href="/">jiggy forge</a></h1>
${body}
</body></html>`;
}

app.get("/healthz", (_req, res) => {
  res.type("text/plain").send("ok");
});

app.get("/", async (_req, res) => {
  const states = await listStates();
  const rows = states
    .map((s) => {
      const name = s.key === "deploy" ? "deploy" : `<a href="/branch/${s.key}">${escapeHtml(s.branch)}</a>`;
      return `<tr><td>${name}</td><td>${statusBadge(s.status)}</td><td><code>${escapeHtml(s.sha.slice(0, 12))}</code></td><td class="muted">${age(s.updated)}</td></tr>`;
    })
    .join("\n");
  const anyRunning = states.some((s) => s.status === "running");
  res.send(
    page(
      "jiggy forge",
      states.length
        ? `<table><tr><th>branch</th><th>status</th><th>sha</th><th>updated</th></tr>${rows}</table>`
        : `<p class="muted">No branches tracked yet. Push one: <code>git push forge my-branch</code></p>`,
      { refresh: anyRunning ? 8 : 0 },
    ),
  );
});

app.get("/branch/:key", async (req, res) => {
  const state = await readState(req.params.key);
  if (!state) return res.status(404).send(page("not found", "<p>No such branch.</p>"));

  const review = await readReview(state.key);
  const chatMessages = review ? await readChat(state.key, review.sha) : [];
  const logText = state.log ? await readFile(state.log, "utf8").catch(() => "") : "";
  const logTail = logText.split("\n").slice(-200).join("\n");

  const mergeSection =
    state.status === "pass"
      ? `<form method="post" action="/branch/${state.key}/merge" onsubmit="return confirm('Merge ${escapeHtml(state.branch)} into master and deploy?')"><button>Merge &amp; deploy</button></form>`
      : `<p class="muted">Merge unlocks when CI passes (current: ${statusBadge(state.status)}).</p>`;

  res.send(
    page(
      state.branch,
      [
        `<h2>${escapeHtml(state.branch)} <span class="muted" style="font-weight:400">@ <code>${escapeHtml(state.sha.slice(0, 12))}</code></span></h2>`,
        `<p>CI: ${statusBadge(state.status)} <span class="muted">(${age(state.updated)})</span></p>`,
        mergeSection,
        renderReviewSections({ state, review, chatMessages, escapeHtml, markdownHtml }),
        logTail ? `<h3>CI log</h3><pre>${escapeHtml(logTail)}</pre>` : "",
        review
          ? `<script src="/assets/diff2html/js/diff2html-ui.min.js"></script><script>${reviewPageScript(state.key)}</script>`
          : "",
      ].join("\n"),
      { refresh: state.status === "running" && !review ? 8 : 0, withReviewAssets: Boolean(review) },
    ),
  );
});

app.post("/branch/:key/chat", async (req, res) => {
  const state = await readState(req.params.key);
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  if (!state) return res.status(404).json({ error: "No such branch." });
  if (!message || message.length > 8000) return res.status(400).json({ error: "Message must be 1-8000 characters." });

  const review = await readReview(state.key);
  if (!review) return res.status(409).json({ error: "No review to chat with yet." });

  const chatMessages = await readChat(state.key, review.sha);
  const prompt = buildChatPrompt({
    branch: state.branch,
    review: review.review,
    diff: review.diff,
    chatMessages,
    message,
  });
  const promptDir = await mkdtemp(path.join(os.tmpdir(), "forge-chat-"));
  const promptPath = path.join(promptDir, "prompt.txt");
  await writeFile(promptPath, prompt, "utf8");

  execFile(
    FORGE_CODEX_VM,
    [review.sha, promptPath],
    { timeout: CHAT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
    async (error, stdout, stderr) => {
      await rm(promptDir, { recursive: true, force: true }).catch(() => {});
      if (error) {
        console.error(`chat: forge-codex-vm failed for ${state.key}: ${String(stderr || error).slice(-500)}`);
        return res.status(502).json({ error: "The review agent did not respond." });
      }
      const { lastMessage } = parseCodexEvents(stdout);
      if (!lastMessage) return res.status(502).json({ error: "The review agent returned no reply." });

      const at = new Date().toISOString();
      const lines =
        `${JSON.stringify({ role: "user", content: message, at })}\n` +
        `${JSON.stringify({ role: "assistant", content: lastMessage, at })}\n`;
      await mkdir(path.join(FORGE_DIR, "chats"), { recursive: true });
      await appendFile(path.join(FORGE_DIR, "chats", chatFileFor(state.key, review.sha)), lines, "utf8").catch(
        (writeError) => {
          console.error(`chat: could not persist thread for ${state.key}: ${writeError}`);
        },
      );
      res.json({ reply: lastMessage });
    },
  );
});

app.post("/branch/:key/merge", async (req, res) => {
  const state = await readState(req.params.key);
  if (!state) return res.status(404).send(page("not found", "<p>No such branch.</p>"));
  execFile(path.join(FORGE_BIN, "forge-merge"), [state.branch], { timeout: 120_000 }, (error, stdout, stderr) => {
    const output = [stdout, stderr].filter(Boolean).join("\n").trim();
    res.send(
      page(
        `merge ${state.branch}`,
        `<h2>${error ? "Merge failed" : "Merged"}</h2><pre>${escapeHtml(output || String(error || ""))}</pre><p><a href="/">Back to branches</a></p>`,
      ),
    );
  });
});

app.listen(PORT, "127.0.0.1", () => {
  console.log(`forge-ui listening at http://127.0.0.1:${PORT} (forge dir: ${FORGE_DIR})`);
});
