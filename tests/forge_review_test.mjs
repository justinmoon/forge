import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  boundedDiff,
  buildChatPrompt,
  buildReviewPrompt,
  parseCodexEvents,
  REVIEW_SCHEMA,
  validateReview,
} from "../bin/review-lib.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// This test runs inside the pre-commit hook, whose environment carries
// GIT_DIR/GIT_INDEX_FILE pointing at the real repo. Every git command below
// MUST use this sanitized env or the fixture commits land on the actual
// checkout (this happened; it was not fun).
const CLEAN_ENV = { ...process.env };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR"]) {
  delete CLEAN_ENV[key];
}

const GOOD_REVIEW = {
  summary: "Adds a widget.",
  steps: [
    {
      title: "Add the widget",
      intent: "So widgets exist",
      affected_files: ["src/widget.ts"],
      evidence_snippets: ["+export function widget() {}"],
      body_markdown: "The widget is added.",
    },
  ],
  risks: [],
};

test("boundedDiff truncates with an explicit marker", () => {
  assert.equal(boundedDiff("short"), "short");
  const truncated = boundedDiff("x".repeat(100), 10);
  assert.ok(truncated.startsWith("xxxxxxxxxx"));
  assert.ok(truncated.includes("[diff truncated to 10 characters]"));
});

test("buildReviewPrompt includes branch context and the diff", () => {
  const prompt = buildReviewPrompt({
    branch: "my-branch",
    commits: "abc feat: x",
    stat: "1 file changed",
    diff: "+++ b/a.ts",
  });
  for (const piece of [
    "my-branch",
    "abc feat: x",
    "1 file changed",
    "+++ b/a.ts",
    "summary",
    "steps",
    "risks",
    "evidence_snippets",
  ]) {
    assert.ok(prompt.includes(piece), `prompt missing ${piece}`);
  }
});

test("buildChatPrompt carries the review, diff, transcript, and question", () => {
  const prompt = buildChatPrompt({
    branch: "my-branch",
    review: GOOD_REVIEW,
    diff: "+++ b/a.ts",
    chatMessages: [
      { role: "user", content: "why step 1?" },
      { role: "assistant", content: "because widgets" },
    ],
    message: "is it tested?",
  });
  for (const piece of [
    "my-branch",
    "Add the widget",
    "+++ b/a.ts",
    "Reviewer: why step 1?",
    "You: because widgets",
    "is it tested?",
    "full checkout",
  ]) {
    assert.ok(prompt.includes(piece), `prompt missing ${piece}`);
  }
  const noHistory = buildChatPrompt({ branch: "b", review: GOOD_REVIEW, diff: "d", chatMessages: [], message: "q" });
  assert.ok(!noHistory.includes("Conversation so far"), "empty transcript is omitted");
});

test("parseCodexEvents extracts the thread id and last agent message", () => {
  const jsonl = [
    '{"type":"thread.started","thread_id":"thread-123"}',
    '{"type":"turn.started"}',
    "not json at all",
    '{"type":"item.completed","item":{"id":"i0","type":"agent_message","text":"first"}}',
    '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"last"}}',
    '{"type":"turn.completed","usage":{}}',
  ].join("\n");

  assert.deepEqual(parseCodexEvents(jsonl), { threadId: "thread-123", lastMessage: "last" });
  assert.deepEqual(parseCodexEvents(""), { threadId: "", lastMessage: "" });
});

test("validateReview accepts a well-formed review", () => {
  const review = validateReview(JSON.stringify(GOOD_REVIEW));
  assert.equal(review.steps.length, 1);
  assert.equal(review.steps[0].title, "Add the widget");
});

test("validateReview rejects malformed payloads with a reason", () => {
  assert.throws(() => validateReview("not json"), /not valid JSON/);
  assert.throws(() => validateReview(JSON.stringify({ ...GOOD_REVIEW, summary: " " })), /summary/);
  assert.throws(() => validateReview(JSON.stringify({ ...GOOD_REVIEW, steps: [] })), /steps/);
  assert.throws(
    () => validateReview(JSON.stringify({ ...GOOD_REVIEW, steps: [{ ...GOOD_REVIEW.steps[0], intent: "" }] })),
    /intent/,
  );
  assert.throws(() => validateReview(JSON.stringify({ ...GOOD_REVIEW, risks: "none" })), /risks/);
});

test("REVIEW_SCHEMA requires the fields the UI renders", () => {
  assert.deepEqual(REVIEW_SCHEMA.required, ["summary", "steps", "risks"]);
  assert.deepEqual(REVIEW_SCHEMA.properties.steps.items.required, [
    "title",
    "intent",
    "affected_files",
    "evidence_snippets",
    "body_markdown",
  ]);
});

test("forge-review writes a review artifact end-to-end against a stub codex", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "forge-review-test-"));
  try {
    // A bare repo with a master branch and a feature branch one commit ahead.
    const bare = path.join(tmp, "repo.git");
    const work = path.join(tmp, "work");
    const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: CLEAN_ENV });
    execFileSync("git", ["init", "--bare", "--initial-branch=master", bare], { encoding: "utf8", env: CLEAN_ENV });
    execFileSync("git", ["clone", bare, work], { encoding: "utf8", env: CLEAN_ENV });
    git(work, "config", "user.email", "test@test");
    git(work, "config", "user.name", "test");
    await writeFile(path.join(work, "a.txt"), "one\n");
    git(work, "add", "a.txt");
    git(work, "commit", "-m", "base");
    git(work, "push", "origin", "master");
    git(work, "checkout", "-b", "feature");
    await writeFile(path.join(work, "a.txt"), "one\ntwo\n");
    git(work, "commit", "-am", "feat: add two");
    git(work, "push", "origin", "feature");
    const sha = git(work, "rev-parse", "HEAD").trim();

    // Stub the VM runner: checks it was handed the sha and real prompt and
    // schema files, then emits a canned schema-shaped review.
    const stub = path.join(tmp, "codex-vm-stub");
    const reviewJson = JSON.stringify(GOOD_REVIEW).replace(/'/g, "");
    await writeFile(
      stub,
      `#!/usr/bin/env bash
set -euo pipefail
[ "$1" = "${sha}" ]
grep -q "feat: add two" "$2"
grep -q "evidence_snippets" "$3"
echo '{"type":"thread.started","thread_id":"stub-thread-42"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":${JSON.stringify(reviewJson)}}}'
`,
    );
    await chmod(stub, 0o755);

    const forgeDir = path.join(tmp, "forge");
    await mkdir(forgeDir, { recursive: true });
    execFileSync("node", [path.join(REPO_ROOT, "bin/forge-review.mjs"), "feature", sha], {
      encoding: "utf8",
      env: { ...CLEAN_ENV, FORGE_DIR: forgeDir, FORGE_BARE_REPO: bare, FORGE_CODEX_VM: stub },
    });

    const artifact = JSON.parse(await readFile(path.join(forgeDir, "reviews", "feature.json"), "utf8"));
    assert.equal(artifact.branch, "feature");
    assert.equal(artifact.sha, sha);
    assert.equal(artifact.sessionId, undefined, "VM runs leave no session to resume");
    assert.equal(artifact.review.steps[0].title, "Add the widget");
    assert.ok(artifact.diff.includes("+two"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
