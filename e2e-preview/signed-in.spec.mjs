/* global process, self, indexedDB, localStorage, sessionStorage */
// Signed-in UI gate on the deployed Vercel preview (real Firebase Auth, real
// Firestore rules, real App Check). The app has no API routes: Firestore rules
// are its only access boundary, so every check goes through the app's own UI.
// Never skips: missing E2E_* secrets fail. Any 5xx response fails the check
// it happened in. Secrets are never logged.
//
// Test titles start with "signed-in:" or "signed-out:"; count.mjs counts the
// passing ones for the preview-smoke/signed-in commit status.
import { test, expect } from "@playwright/test";
import { randomBytes } from "node:crypto";

const base = (process.env.PREVIEW_URL || "").replace(/\/$/, "");
const email = process.env.E2E_EMAIL?.trim() ?? "";
const password = process.env.E2E_PASSWORD ?? "";
// No session has this id, so Firestore rules must deny the read.
const sessionId = randomBytes(15).toString("hex").slice(0, 24);

function requireEnv() {
  const missing = ["E2E_EMAIL", "E2E_PASSWORD"].filter((k) => !process.env[k]?.trim());
  expect(missing, "required E2E secrets are missing (set them as repo secrets)").toEqual([]);
  expect(base, "PREVIEW_URL is not set").not.toBe("");
}

/** Records every 5xx response the page receives, from any host. */
function watchServerErrors(page) {
  const errors = [];
  page.on("response", (res) => {
    if (res.status() >= 500) errors.push(`${res.status()} ${res.request().method()} ${res.url().split("?")[0]}`);
  });
  return errors;
}

// True when the Firebase JS SDK has a persisted signed-in user (IndexedDB or localStorage).
async function firebaseUser(page) {
  return page.evaluate(() => new Promise((resolve) => {
    for (const store of [localStorage, sessionStorage])
      for (let i = 0; i < store.length; i++) if (store.key(i)?.startsWith("firebase:authUser:")) return resolve(true);
    const req = indexedDB.open("firebaseLocalStorageDb");
    req.onerror = () => resolve(false);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("firebaseLocalStorage")) return resolve(false);
      const all = db.transaction("firebaseLocalStorage", "readonly").objectStore("firebaseLocalStorage").getAll();
      all.onsuccess = () => resolve(all.result.some((x) => String(x?.fbase_key || "").startsWith("firebase:authUser:")));
      all.onerror = () => resolve(false);
    };
  })).catch(() => false); // navigation in progress: poll again
}

// The footer nav inside <main> has its own "Sign out"; this is the account page's button.
const accountSignOut = (page) => page.locator("main section").getByRole("button", { name: "Sign out" });

const LOAD_FAILED = "Couldn't load this transcript";
const NO_ACCESS = "You don't have access to this transcript";

test.describe("signed out", () => {
  let errors;
  test.beforeEach(({ page }) => {
    requireEnv();
    errors = watchServerErrors(page);
  });
  test.afterEach(() => expect(errors, "5xx responses").toEqual([]));

  test("signed-out: /account shows only a sign-in prompt", async ({ page }) => {
    await page.goto(base + "/account");
    await expect(page.getByText("Sign in to share live captions and see captions shared with you.")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('main a[href="/sign-in?redirect=%2Faccount"]')).toBeVisible();
    await expect(page.getByRole("heading", { name: "Your shared sessions" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  });

  test("signed-out: /s/:id blocks the transcript behind sign-in", async ({ page }) => {
    await page.goto(`${base}/s/${sessionId}`);
    await expect(page.getByRole("heading", { name: "Live captions shared with you" })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(`a[href="/sign-in?redirect=%2Fs%2F${sessionId}"]`)).toBeVisible();
    await expect(page.getByText(NO_ACCESS)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Stop listening" })).toHaveCount(0);
  });

  test("signed-out: home offers sign-in, not live sharing", async ({ page }) => {
    await page.goto(base + "/");
    await expect(page.locator("header").getByRole("link", { name: "Sign in" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("link", { name: "Share live" })).toHaveAttribute("href", "/sign-in?redirect=%2F");
    await expect(page.locator("header").getByRole("link", { name: /^Account for / })).toHaveCount(0);
  });
});

test.describe("signed in", () => {
  test.describe.configure({ mode: "serial" });
  let context;
  let page;
  let errors;

  let diagnostics = [];

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    // Firestore enforces App Check. Headless Chromium can't pass reCAPTCHA, so CI
    // uses a debug token registered for the web app in the Firebase console.
    const debugToken = process.env.E2E_APPCHECK_DEBUG_TOKEN?.trim();
    if (debugToken) await context.addInitScript((t) => { self.FIREBASE_APPCHECK_DEBUG_TOKEN = t; }, debugToken);
    page = await context.newPage();
    errors = watchServerErrors(page);
    // Printed only when a check fails. URLs drop their query strings, which can carry keys.
    page.on("console", (m) => {
      if (m.type() === "error" || m.type() === "warning") diagnostics.push(`console.${m.type()}: ${m.text().slice(0, 400)}`);
    });
    page.on("response", (res) => {
      if (res.status() >= 400 && /googleapis\.com|recaptcha/.test(res.url())) diagnostics.push(`HTTP ${res.status()} ${res.url().split("?")[0]}`);
    });
  });
  test.afterAll(async () => context?.close());
  test.beforeEach(() => {
    requireEnv();
    diagnostics = [];
  });
  test.afterEach(({ browserName }, testInfo) => {
    if (testInfo.status !== testInfo.expectedStatus && diagnostics.length)
      process.stdout.write(`Browser (${browserName}) diagnostics for "${testInfo.title}":\n${diagnostics.map((d) => `  ${d}`).join("\n")}\n`);
    expect(errors, "5xx responses").toEqual([]);
  });

  test("signed-in: sign in through the /sign-in form and stay signed in after a reload", async () => {
    await page.goto(base + "/sign-in?redirect=%2Faccount");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const formError = page.locator("form [role=alert]");
    await expect(page.getByRole("heading", { name: "Account", exact: true }).or(formError).first()).toBeVisible({ timeout: 30_000 });
    expect(await formError.allInnerTexts(), "sign-in form error").toEqual([]);
    await page.waitForURL((url) => url.pathname === "/account", { timeout: 30_000 });
    await expect.poll(() => firebaseUser(page), { timeout: 30_000, message: "Firebase user after sign-in" }).toBe(true);
    await page.reload();
    await expect.poll(() => firebaseUser(page), { timeout: 30_000, message: "Firebase user after reload" }).toBe(true);
    await expect(page.locator("header").getByRole("link", { name: `Account for ${email}` })).toBeVisible({ timeout: 30_000 });
  });

  test("signed-in: /account shows the profile and loads both session lists from Firestore", async () => {
    await page.goto(base + "/account");
    await expect(page.locator("#profile-heading + p")).toHaveText(email, { timeout: 30_000, ignoreCase: true });
    await expect(page.getByRole("heading", { name: "Verify your email" }), "E2E_EMAIL account must have a verified email").toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Your shared sessions" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Shared with you" })).toBeVisible();
    // Both lists must finish loading; a rules or App Check rejection shows LOAD_FAILED.
    // Later checks rely on this one proving App Check works.
    await expect(page.getByRole("status").filter({ hasText: "Loading…" })).toHaveCount(0, { timeout: 30_000 });
    await expect(
      page.getByText(LOAD_FAILED),
      "Firestore session lists failed to load. If diagnostics show an App Check error, set E2E_APPCHECK_DEBUG_TOKEN"
    ).toHaveCount(0);
    const owned = page.locator('section[aria-labelledby="owned-heading"]');
    const shared = page.locator('section[aria-labelledby="shared-heading"]');
    await expect(owned.locator("li").or(owned.getByText("You haven't shared any sessions yet.")).first()).toBeVisible();
    await expect(shared.locator("li").or(shared.getByText("Nothing has been shared with you yet.")).first()).toBeVisible();
    await expect(accountSignOut(page)).toBeVisible();
  });

  test("signed-in: home offers live sharing to this account", async () => {
    await page.goto(base + "/");
    await expect(page.locator("header").getByRole("link", { name: `Account for ${email}` })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("header").getByRole("link", { name: "Sign in" })).toHaveCount(0);
    const share = page.getByRole("button", { name: /^(Share live|Live)/ });
    await share.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: /^(Share live captions|Sharing live)$/ })).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByText("Verify your email address before sharing")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toHaveCount(0);
  });

  test("signed-in: /sign-in recognises the signed-in account", async () => {
    await page.goto(base + "/sign-in");
    await expect(page.getByRole("heading", { name: "You're signed in" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(`Signed in as ${email}.`, { exact: false })).toBeVisible();
    await expect(page.getByLabel("Password", { exact: true })).toHaveCount(0);
  });

  test("signed-in: Firestore rules deny a transcript not shared with this account", async () => {
    await page.goto(`${base}/s/${sessionId}`);
    await expect(page.getByText(NO_ACCESS)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(`You're signed in as ${email}.`, { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in with a different email" })).toBeVisible();
    await expect(page.getByText(LOAD_FAILED)).toHaveCount(0);
  });

  test("signed-in: Sign out on /account ends the session", async () => {
    await page.goto(base + "/account");
    await accountSignOut(page).click();
    await page.waitForURL((url) => url.pathname === "/", { timeout: 30_000 });
    await expect(page.locator("header").getByRole("link", { name: "Sign in" })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => firebaseUser(page), { timeout: 15_000, message: "Firebase user after sign-out" }).toBe(false);
    await page.goto(base + "/account");
    await expect(page.getByText("Sign in to share live captions and see captions shared with you.")).toBeVisible({ timeout: 30_000 });
  });
});
