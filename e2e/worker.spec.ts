import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";

const WORKER_SCRIPT = /\/assets\/secretWork\.worker-[^/]+\.js$/;
// More than one chunk and more than what opening fetches, so that downloading
// reads ranges through the page.
const CONTENTS = "worker test ".repeat(200_000);
const PASSWORD = "testpassword123";

/** Records what the content security policy blocks, from before the app runs. */
async function recordViolations(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { cspViolations: string[] }).cspViolations = seen;
    document.addEventListener("securitypolicyviolation", (event) =>
      seen.push(`${event.effectiveDirective} ${event.blockedURI}`),
    );
  });
  return () =>
    page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations);
}

async function shareFile(page: Page): Promise<string> {
  await page.goto("/share");
  await page.setInputFiles('input[type="file"]', {
    name: "worker.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(CONTENTS),
  });
  await page.getByRole("button", { name: "Password" }).click();
  await page.fill('input[type="password"]', PASSWORD);
  await page.click('button[type="submit"]');
  await expect(page.getByRole("heading", { name: "Your link is ready" })).toBeVisible({
    timeout: 20000,
  });
  return (await page.getByTestId("share-link").textContent()) ?? "";
}

async function openFile(page: Page, shareUrl: string) {
  await page.goto(shareUrl);
  await page.fill('input[type="password"]', PASSWORD);
  await page.getByRole("button", { name: "Show the files" }).click();
  await expect(page.locator("h1")).toHaveText("Here's your file", { timeout: 20000 });
}

async function downloadFile(page: Page, path: string) {
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 20000 }),
    page.getByRole("button", { name: "Download file" }).click(),
  ]);
  await download.saveAs(path);
  expect(await readFile(path, "utf8")).toBe(CONTENTS);
}

test.describe("Encryption off the main thread", () => {
  test("a worker encrypts and decrypts, within the content security policy", async ({
    page,
  }, testInfo) => {
    const violations = await recordViolations(page);
    const started: string[] = [];
    page.on("worker", (worker) => started.push(worker.url()));

    const shareUrl = await shareFile(page);
    expect(started).toEqual([expect.stringMatching(WORKER_SCRIPT)]);
    // It ended with the upload, and its keys with it.
    await expect.poll(() => page.workers().length).toBe(0);
    expect(await violations()).toEqual([]);

    await openFile(page, shareUrl);
    // One the page had given up on would be gone by now.
    expect(page.workers().map((worker) => worker.url())).toEqual([
      expect.stringMatching(WORKER_SCRIPT),
    ]);
    await downloadFile(page, testInfo.outputPath("worker.txt"));
    expect(await violations()).toEqual([]);
  });

  test("the page does it itself when the worker's script is gone, as after a deploy", async ({
    page,
  }, testInfo) => {
    let asked = 0;
    await page.route(WORKER_SCRIPT, async (route) => {
      asked++;
      await route.fulfill({ status: 404 });
    });

    const shareUrl = await shareFile(page);
    await openFile(page, shareUrl);
    await downloadFile(page, testInfo.outputPath("worker.txt"));

    expect(asked).toBe(2);
    expect(page.workers()).toEqual([]);
  });
});
