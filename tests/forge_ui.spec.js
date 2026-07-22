import { expect, test } from "@playwright/test";

const BASE = "http://127.0.0.1:4398";

test("branch page walks review steps, renders risks and the diff", async ({ page }) => {
  await page.goto(`${BASE}/branch/test-branch`);

  // Step 1 visible, step 2 hidden.
  await expect(page.locator('[data-step="0"]')).toBeVisible();
  await expect(page.locator('[data-step="0"]')).toContainText("Add the greeting module");
  await expect(page.locator('[data-step="1"]')).toBeHidden();
  await expect(page.locator("#step-counter")).toHaveText("1 / 2");

  // Evidence snippet shows the actual diff lines, colored.
  await expect(page.locator('[data-step="0"] .snippet .add').first()).toContainText("export function greet");

  // Next button and keyboard both navigate.
  await page.locator("#step-next").click();
  await expect(page.locator('[data-step="1"]')).toBeVisible();
  await expect(page.locator("#step-counter")).toHaveText("2 / 2");
  await page.keyboard.press("[");
  await expect(page.locator('[data-step="0"]')).toBeVisible();

  // Risks section renders.
  await expect(page.locator(".risk")).toContainText("does not escape");

  // diff2html rendered the embedded diff client-side.
  await expect(page.locator("#diff-container .d2h-wrapper")).toBeVisible();
  await expect(page.locator("#diff-container")).toContainText("src/greet.ts");

  // Merge button present since CI status is pass.
  await expect(page.getByRole("button", { name: /Merge/ })).toBeVisible();
});

test("chat resumes the review session and persists the thread", async ({ page }) => {
  await page.goto(`${BASE}/branch/test-branch`);

  await page.locator("#chat-input").fill("Why swap the log?");
  await page.locator("#chat-form button[type=submit]").click();

  await expect(page.locator(".chat-msg.user").last()).toContainText("Why swap the log?");
  await expect(page.locator(".chat-msg.assistant").last()).toContainText("Stub reply: step 2 swaps the log");

  // Thread persisted server-side: still there after reload.
  await page.reload();
  await expect(page.locator(".chat-msg.assistant").last()).toContainText("Stub reply: step 2 swaps the log");
});
