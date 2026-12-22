import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

const FILENAME = "large.bin";
const SIZE = 100 * 1024 * 1024;
const TIMEOUT = 60_000;

/**
 * The page makes the file itself, so it needn't travel into the browser.
 * Its bytes differ from place to place: a piece out of order would show.
 */
async function chooseLargeFile(page: Page) {
  await page.evaluate(
    ({ name, size }) => {
      const words = new Uint32Array(size / 4).map((_, i) => Math.imul(i, 2654435761));
      const transfer = new DataTransfer();
      transfer.items.add(new File([words], name));
      const input = document.querySelector<HTMLInputElement>('input[type="file"]');
      if (!input) throw new Error("no file input");
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    },
    { name: FILENAME, size: SIZE },
  );
}

function expectedSha256(): string {
  const words = new Uint32Array(SIZE / 4).map((_, i) => Math.imul(i, 2654435761));
  return createHash("sha256").update(new Uint8Array(words.buffer)).digest("hex");
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Answers the save dialog, which no test can click, with a file in the
 * origin's private file system: the same kind of handle, but no dialog.
 */
async function answerSaveDialog(page: Page) {
  await page.addInitScript(() => {
    Object.assign(window, {
      showSaveFilePicker: async ({ suggestedName }: { suggestedName: string }) => {
        const root = await navigator.storage.getDirectory();
        return root.getFileHandle(suggestedName, { create: true });
      },
    });
  });
}

/** The files in the origin's private file system, as name and SHA-256. */
function filesOnDisk(page: Page): Promise<Array<[string, string]>> {
  return page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const files: Array<[string, string]> = [];
    for await (const [name, handle] of root as unknown as AsyncIterable<
      [string, FileSystemFileHandle]
    >) {
      const content = await (await handle.getFile()).arrayBuffer();
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", content));
      files.push([name, Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")]);
    }
    return files;
  });
}

async function shareAndOpenLargeFile(page: Page) {
  await page.goto("/share");
  await chooseLargeFile(page);
  await page.click('button[type="submit"]');
  await expect(page.getByRole("heading", { name: "Your link is ready" })).toBeVisible({
    timeout: TIMEOUT,
  });
  const shareUrl = (await page.getByTestId("share-link").textContent()) ?? "";
  await page.goto(shareUrl);
  await page.getByRole("button", { name: "Show the files" }).click();
  await expect(page.locator("h1")).toHaveText("Here's your file", { timeout: TIMEOUT });
}

test.describe("A file of 100 MiB", () => {
  test.setTimeout(3 * TIMEOUT);

  test("is saved from memory where there is no save dialog", async ({ page }, testInfo) => {
    // Firefox and WebKit have none; without it, Chromium takes the same path.
    await page.addInitScript(() => {
      delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    });
    await shareAndOpenLargeFile(page);

    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: TIMEOUT }),
      page.getByRole("button", { name: "Download file" }).click(),
    ]);
    expect(download.suggestedFilename()).toBe(FILENAME);
    const path = testInfo.outputPath(FILENAME);
    await download.saveAs(path);
    expect(await sha256File(path)).toBe(expectedSha256());
  });

  test("goes to the file chosen in the save dialog, and leaves nothing when it fails", async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== "chromium", "only Chromium has showSaveFilePicker");
    await answerSaveDialog(page);
    await shareAndOpenLargeFile(page);

    await test.step("the server refuses a range", async () => {
      let ranges = 0;
      await page.route("**/blob", (route) =>
        ++ranges > 2 ? route.fulfill({ status: 400, json: {} }) : route.continue(),
      );
      await page.getByRole("button", { name: "Download file" }).click();
      await expect(page.locator("[data-sonner-toast]")).toBeVisible({ timeout: TIMEOUT });
      await expect.poll(() => filesOnDisk(page)).toEqual([]);
      await page.unroute("**/blob");
    });

    await test.step("the next try", async () => {
      await page.getByRole("button", { name: "Download file" }).click();
      await expect(page.getByText("Saved to the file you chose.")).toBeVisible({
        timeout: TIMEOUT,
      });
      expect(await filesOnDisk(page)).toEqual([[FILENAME, expectedSha256()]]);
    });
  });
});
