// Pure helpers for forge-review and the forge-ui chat: prompt construction,
// codex --json event parsing, and review validation. No I/O here so the
// pieces are unit-testable.

export const REVIEW_DIFF_LIMIT = 60_000;

export function boundedDiff(diff, limit = REVIEW_DIFF_LIMIT) {
  if (diff.length <= limit) return diff;
  return `${diff.slice(0, limit)}\n[diff truncated to ${limit} characters]`;
}

// Enforced by codex exec --output-schema, so the model cannot reply with
// prose or fenced markdown; validateReview below is the safety net.
export const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    steps: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          intent: { type: "string" },
          affected_files: { type: "array", items: { type: "string" } },
          evidence_snippets: { type: "array", items: { type: "string" } },
          body_markdown: { type: "string" },
        },
        required: ["title", "intent", "affected_files", "evidence_snippets", "body_markdown"],
        additionalProperties: false,
      },
    },
    risks: { type: "array", items: { type: "string" } },
  },
  required: ["summary", "steps", "risks"],
  additionalProperties: false,
};

export function buildReviewPrompt({ branch, commits, stat, diff }) {
  return `Review this branch of "jiggy", a personal local-first notes/reading app
(node/TypeScript, Express, NixOS host config under infra/). It is a solo
project with an agent-heavy workflow — be direct and skip ceremony.

Your working directory is a full checkout of the branch. Read any file you
need beyond the diff — surrounding code, callers, tests — before judging a
change.

Produce a step-by-step tutorial of the branch for a reviewer:

- summary: 2-4 sentences on what the branch does and why it appears to exist.
- steps: the order a reviewer should read the change in. Each step covers one
  coherent piece of the branch: a short title, the intent behind it, the
  affected files, evidence_snippets quoting the relevant diff lines (compact
  excerpts of the actual +/- lines, a few lines each — enough to see the
  change without opening the diff), and body_markdown explaining what changed
  and how it connects to the other steps.
- risks: concrete bugs, missing cases, or design questions — each one string
  with file references. Use an empty array if the branch looks solid instead
  of inventing problems.

Branch: ${branch}
Commits:
${commits}

Diffstat:
${stat}

Diff (may be truncated):
${diff}`;
}

// Chat is stateless: every message rebuilds the full context (review, diff,
// prior transcript) because codex runs in a throwaway VM with no session to
// resume.
export function buildChatPrompt({ branch, review, diff, chatMessages, message }) {
  const transcript = (chatMessages || [])
    .map((entry) => `${entry.role === "user" ? "Reviewer" : "You"}: ${entry.content}`)
    .join("\n\n");
  return `You are the review bot for branch "${branch}" of "jiggy", a personal
local-first notes/reading app. You previously wrote the step-by-step review
below; the reviewer is now asking follow-up questions about the branch.

Your working directory is a full checkout of the branch. Read files or run
read-only git commands when the diff alone cannot answer the question.

Your review:
${JSON.stringify(review, null, 2)}

Diff (may be truncated):
${diff}
${transcript ? `\nConversation so far:\n${transcript}\n` : ""}
Reviewer's question: ${message}

Answer directly in plain markdown (no JSON).`;
}

// codex exec --json emits JSONL events; we need the final agent message
// text (threadId is still parsed for callers that want it).
export function parseCodexEvents(jsonl) {
  let threadId = "";
  let lastMessage = "";

  for (const line of jsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (event.type === "thread.started" && typeof event.thread_id === "string") {
      threadId = event.thread_id;
    }
    if (
      event.type === "item.completed" &&
      event.item?.type === "agent_message" &&
      typeof event.item.text === "string"
    ) {
      lastMessage = event.item.text;
    }
  }

  return { threadId, lastMessage };
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function stringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Parse and validate a review payload; throws with a reason on bad shape. */
export function validateReview(text) {
  let review;
  try {
    review = JSON.parse(text);
  } catch (error) {
    throw new Error(`review is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!nonEmptyString(review?.summary)) throw new Error("review.summary is missing or empty");
  if (!Array.isArray(review.steps) || review.steps.length === 0) throw new Error("review.steps is missing or empty");
  review.steps.forEach((step, index) => {
    if (!nonEmptyString(step?.title)) throw new Error(`steps[${index}].title is missing or empty`);
    if (!nonEmptyString(step?.intent)) throw new Error(`steps[${index}].intent is missing or empty`);
    if (!stringArray(step?.affected_files)) throw new Error(`steps[${index}].affected_files is not a string array`);
    if (!stringArray(step?.evidence_snippets))
      throw new Error(`steps[${index}].evidence_snippets is not a string array`);
    if (!nonEmptyString(step?.body_markdown)) throw new Error(`steps[${index}].body_markdown is missing or empty`);
  });
  if (!stringArray(review.risks)) throw new Error("review.risks is not a string array");

  return review;
}
