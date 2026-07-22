// Generate a step-by-step AI tutorial review of a branch (schema-enforced
// JSON output). codex runs inside an ephemeral microVM via forge-codex-vm —
// never on the host itself — with a full checkout of the branch to read.
// Invoked by bin/forge-review as: forge-review <branch> <sha>.
// Output: $FORGE_DIR/reviews/<branch>.json
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boundedDiff, buildReviewPrompt, parseCodexEvents, REVIEW_SCHEMA, validateReview } from "./review-lib.mjs";

const FORGE_DIR = process.env.FORGE_DIR || path.join(os.homedir(), "forge");
const BARE_REPO = process.env.FORGE_BARE_REPO || path.join(os.homedir(), "git", "jiggy.git");
const FORGE_CODEX_VM =
  process.env.FORGE_CODEX_VM || path.join(path.dirname(fileURLToPath(import.meta.url)), "forge-codex-vm");
// Covers the VM boot (possibly queued behind CI's boot), the guest clone,
// and codex itself.
const CODEX_TIMEOUT_MS = 600_000;

// Git-hook contexts export these; inherited, they would redirect every git
// command below at the calling repo instead of BARE_REPO.
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR"]) {
  delete process.env[key];
}

const [branch, sha] = process.argv.slice(2);
if (!branch || !sha) {
  console.error("usage: forge-review <branch> <sha>");
  process.exit(2);
}

function bareGit(...args) {
  return execFileSync("git", ["-C", BARE_REPO, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function sanitize(name) {
  return name.replace(/[^A-Za-z0-9_.-]/g, "-");
}

let base = "";
try {
  base = bareGit("merge-base", "master", sha).trim();
} catch {
  base = "";
}
if (!base || base === sha) {
  console.log(`forge-review: nothing to review for ${branch}@${sha.slice(0, 12)}`);
  process.exit(0);
}

const commits = bareGit("log", "--oneline", `${base}..${sha}`).trim();
const stat = bareGit("diff", "--stat", base, sha).trim().split("\n").slice(-40).join("\n");
const diff = boundedDiff(bareGit("diff", base, sha));

const prompt = buildReviewPrompt({ branch, commits, stat, diff });
const workDir = mkdtempSync(path.join(os.tmpdir(), "forge-review-"));
const schemaPath = path.join(workDir, "schema.json");
const promptPath = path.join(workDir, "prompt.txt");
writeFileSync(schemaPath, JSON.stringify(REVIEW_SCHEMA));
writeFileSync(promptPath, prompt);

function runCodex() {
  const result = spawnSync(FORGE_CODEX_VM, [sha, promptPath, schemaPath], {
    encoding: "utf8",
    timeout: CODEX_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.stderr) console.error(result.stderr.trim().split("\n").slice(-20).join("\n"));
  if (result.status !== 0) {
    throw new Error(`forge-codex-vm failed (status ${result.status})`);
  }
  const { lastMessage } = parseCodexEvents(result.stdout);
  if (!lastMessage) throw new Error("codex produced no agent message");
  return { review: validateReview(lastMessage) };
}

console.log(`forge-review: reviewing ${branch}@${sha.slice(0, 12)} (${prompt.length} chars)`);

let generated;
try {
  try {
    generated = runCodex();
  } catch (firstError) {
    console.log(`forge-review: retrying after: ${firstError instanceof Error ? firstError.message : firstError}`);
    generated = runCodex();
  }
} catch (error) {
  console.error(`forge-review: failed: ${error instanceof Error ? error.message : error}`);
  rmSync(workDir, { recursive: true, force: true });
  process.exit(1);
}
rmSync(workDir, { recursive: true, force: true });

const artifact = {
  branch,
  sha,
  generatedAt: new Date().toISOString(),
  review: generated.review,
  diff,
};

mkdirSync(path.join(FORGE_DIR, "reviews"), { recursive: true });
const outPath = path.join(FORGE_DIR, "reviews", `${sanitize(branch)}.json`);
writeFileSync(`${outPath}.tmp`, `${JSON.stringify(artifact, null, 2)}\n`);
renameSync(`${outPath}.tmp`, outPath);
console.log(`forge-review: wrote ${outPath} (${generated.review.steps.length} steps)`);
