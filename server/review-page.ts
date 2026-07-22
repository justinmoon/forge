// Server-side rendering for the tutorial review sections of a branch page:
// step carousel, risks, discussion thread, and the embedded diff payload.
// Kept apart from the express wiring so it stays readable and testable.

interface ReviewStep {
  title: string;
  intent: string;
  affected_files: string[];
  evidence_snippets: string[];
  body_markdown: string;
}

export interface ReviewArtifact {
  branch: string;
  sha: string;
  generatedAt: string;
  // Present only on artifacts generated before codex moved into microVMs;
  // chat no longer resumes sessions.
  sessionId?: string;
  review: {
    summary: string;
    steps: ReviewStep[];
    risks: string[];
  };
  diff: string;
}

export interface ChatMessageView {
  role: "user" | "assistant";
  content: string;
}

interface RenderContext {
  state: { key: string; sha: string };
  review: ReviewArtifact | null;
  chatMessages: ChatMessageView[];
  escapeHtml: (value: string) => string;
  markdownHtml: (markdown: string) => string;
}

export function chatFileFor(key: string, sha: string): string {
  return `${key}-${sha.slice(0, 12)}.jsonl`;
}

/** Color diff evidence snippets line-by-line (+/-/@@) without a highlighter. */
function snippetHtml(snippet: string, escapeHtml: (value: string) => string): string {
  const lines = snippet.split("\n").map((line) => {
    const escaped = escapeHtml(line);
    if (line.startsWith("+")) return `<span class="add">${escaped}</span>`;
    if (line.startsWith("-")) return `<span class="del">${escaped}</span>`;
    if (line.startsWith("@@")) return `<span class="hunk">${escaped}</span>`;
    return escaped;
  });
  return `<pre class="snippet"><code>${lines.join("\n")}</code></pre>`;
}

function stepHtml(step: ReviewStep, index: number, total: number, ctx: RenderContext): string {
  const files = step.affected_files.map((file) => `<code>${ctx.escapeHtml(file)}</code>`).join(" ");
  return `<div class="step" data-step="${index}"${index === 0 ? "" : ' style="display:none"'}>
    <h4>${index + 1}. ${ctx.escapeHtml(step.title)} <span class="muted" style="font-weight:400">(${index + 1}/${total})</span></h4>
    <p><em>${ctx.escapeHtml(step.intent)}</em></p>
    ${files ? `<p class="files muted">${files}</p>` : ""}
    ${step.evidence_snippets.map((snippet) => snippetHtml(snippet, ctx.escapeHtml)).join("\n")}
    ${ctx.markdownHtml(step.body_markdown)}
  </div>`;
}

// The diff goes into a JSON script tag; escape "</" so diff content that
// contains "</script>" cannot break out of the tag.
function jsonForScriptTag(value: unknown): string {
  return JSON.stringify(value).replace(/<\//g, "<\\/");
}

export function renderReviewSections(ctx: RenderContext): string {
  const { review, state } = ctx;
  if (!review) return `<p class="muted">No AI review yet.</p>`;

  const staleNote =
    review.sha !== state.sha
      ? `<p class="muted">Review is for an older push (<code>${ctx.escapeHtml(review.sha.slice(0, 12))}</code>); a new one may still be generating.</p>`
      : "";

  const steps = review.review.steps;
  const stepsSection = `
    <h3>Review</h3>
    ${staleNote}
    ${ctx.markdownHtml(review.review.summary)}
    <div id="steps">${steps.map((step, index) => stepHtml(step, index, steps.length, ctx)).join("\n")}</div>
    <div class="step-nav">
      <button type="button" class="subtle" id="step-prev">&lsaquo; prev</button>
      <span class="muted" id="step-counter">1 / ${steps.length}</span>
      <button type="button" class="subtle" id="step-next">next &rsaquo;</button>
      <span class="muted" style="font-size:0.8rem">(or [ and ] keys)</span>
    </div>`;

  const risksSection = review.review.risks.length
    ? `<h3>Risks &amp; questions</h3>${review.review.risks.map((risk) => `<div class="risk">${ctx.markdownHtml(risk)}</div>`).join("\n")}`
    : `<h3>Risks &amp; questions</h3><p class="muted">None flagged.</p>`;

  const chatSection = `
    <h3>Discussion</h3>
    <div class="chat">
      <p class="muted" style="margin-top:0">Ask the agent that wrote this review — it still has the diff and the tutorial in context. New pushes start a fresh thread.</p>
      <div id="chat-messages">${ctx.chatMessages
        .map(
          (message) =>
            `<div class="chat-msg ${message.role === "user" ? "user" : "assistant"}">${ctx.escapeHtml(message.content)}</div>`,
        )
        .join("\n")}</div>
      <form id="chat-form">
        <textarea id="chat-input" placeholder="Why is step 2 done that way?" required></textarea>
        <button type="submit" id="chat-send">Send</button>
      </form>
    </div>`;

  const diffSection = `
    <h3>Diff <button type="button" class="subtle" id="diff-toggle">side-by-side</button></h3>
    <script type="application/json" id="diff-data">${jsonForScriptTag({ diff: review.diff })}</script>
    <div id="diff-container"></div>`;

  return [stepsSection, risksSection, chatSection, diffSection].join("\n");
}

/** Client behavior for the review page. Plain JS, no framework. */
export function reviewPageScript(key: string): string {
  return `
(function () {
  var steps = Array.prototype.slice.call(document.querySelectorAll("#steps .step"));
  var counter = document.getElementById("step-counter");
  var current = 0;
  function show(index) {
    current = Math.max(0, Math.min(steps.length - 1, index));
    steps.forEach(function (step, i) { step.style.display = i === current ? "" : "none"; });
    counter.textContent = (current + 1) + " / " + steps.length;
  }
  document.getElementById("step-prev").addEventListener("click", function () { show(current - 1); });
  document.getElementById("step-next").addEventListener("click", function () { show(current + 1); });
  document.addEventListener("keydown", function (event) {
    if (event.target && /TEXTAREA|INPUT/.test(event.target.tagName)) return;
    if (event.key === "[") show(current - 1);
    if (event.key === "]") show(current + 1);
  });

  var diff = JSON.parse(document.getElementById("diff-data").textContent).diff;
  var container = document.getElementById("diff-container");
  var toggle = document.getElementById("diff-toggle");
  var format = localStorage.getItem("forge-diff-format") || "line-by-line";
  function renderDiff() {
    toggle.textContent = format === "line-by-line" ? "side-by-side" : "unified";
    var ui = new Diff2HtmlUI(container, diff, {
      drawFileList: true,
      matching: "lines",
      outputFormat: format,
      highlight: true,
      colorScheme: window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    });
    ui.draw();
    ui.highlightCode();
  }
  toggle.addEventListener("click", function () {
    format = format === "line-by-line" ? "side-by-side" : "line-by-line";
    localStorage.setItem("forge-diff-format", format);
    renderDiff();
  });
  renderDiff();

  var form = document.getElementById("chat-form");
  var input = document.getElementById("chat-input");
  var send = document.getElementById("chat-send");
  var messages = document.getElementById("chat-messages");
  function addMessage(role, content) {
    var div = document.createElement("div");
    div.className = "chat-msg " + role;
    div.textContent = content;
    messages.appendChild(div);
    div.scrollIntoView({ block: "nearest" });
    return div;
  }
  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var text = input.value.trim();
    if (!text) return;
    input.value = "";
    send.disabled = true;
    addMessage("user", text);
    var pending = addMessage("assistant", "Thinking...");
    fetch("/branch/${key}/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text }),
    })
      .then(function (response) { return response.json().then(function (body) { return { ok: response.ok, body: body }; }); })
      .then(function (result) {
        pending.textContent = result.ok ? result.body.reply : (result.body.error || "Chat failed.");
      })
      .catch(function () { pending.textContent = "Chat failed."; })
      .finally(function () { send.disabled = false; });
  });
})();
`;
}
