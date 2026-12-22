// @vitest-environment node
import { CURRENT_PASSWORD_KDF, createStreamBundle, KeySet } from "@secretli/format";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api";
import { DirectSecretWork } from "../secretWork";
import { SecretWorker, WORKER_START_MS } from "../secretWorker";
import { serveSecretWork, type WorkerPort } from "../secretWorkPort";
import { OLD_PASSWORD_BLOB_TOKEN, VECTOR_PASSWORD, VECTOR_SHARE_SECRET } from "./envelopeVectors";

const PART_SIZE = 1024 * 1024;

/**
 * A worker as far as SecretWorker can tell: the worker's end of the channel
 * over a real MessageChannel, which clones and transfers like a browser.
 */
class ChannelWorker {
  static all: ChannelWorker[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  terminated = false;
  received: unknown[] = [];
  readonly url: URL;
  readonly options: WorkerOptions;
  private readonly channel = new MessageChannel();

  constructor(url: URL, options: WorkerOptions) {
    this.url = url;
    this.options = options;
    ChannelWorker.all.push(this);
    this.channel.port1.onmessage = (event) => {
      if (!this.terminated) this.onmessage?.(event as unknown as MessageEvent);
    };
    this.run(this.channel.port2 as unknown as WorkerPort);
  }

  protected run(port: WorkerPort) {
    serveSecretWork(port, new DirectSecretWork());
  }

  postMessage(message: unknown, transfer: Transferable[] = []) {
    this.received.push(message);
    this.channel.port1.postMessage(message, transfer as unknown as ArrayBuffer[]);
  }

  terminate() {
    this.terminated = true;
    this.channel.port1.close();
  }
}

/** A worker whose script never answers. */
class SilentWorker extends ChannelWorker {
  protected override run() {}
}

function useWorker(worker: unknown) {
  vi.stubGlobal("Worker", worker);
}

async function bundleOf(files: Record<string, string>, password?: string) {
  const base = await KeySet.generateRandom();
  const { shareSecret } = base.getEncoded();
  const keySet = password
    ? await KeySet.fromShareSecret(shareSecret, password, CURRENT_PASSWORD_KDF)
    : base;
  const bundle = await createStreamBundle(
    Object.entries(files).map(([name, content]) => new File([content], name)),
    keySet,
  );
  const blob = new Uint8Array(await bundle.blob.arrayBuffer());
  const fetchRange = vi.fn(async (start: number, end: number) => blob.slice(start, end + 1));
  return { blob, shareSecret, blobToken: keySet.getEncoded().blobToken, fetchRange };
}

/** A promise to wait for, and the way to settle it. */
function signalOnce() {
  let now = () => {};
  const heard = new Promise<void>((resolve) => {
    now = resolve;
  });
  return { heard, now: () => now() };
}

const open: SecretWorker[] = [];
function newWorker(): SecretWorker {
  const worker = new SecretWorker();
  open.push(worker);
  return worker;
}

beforeEach(() => {
  ChannelWorker.all = [];
});

afterEach(() => {
  for (const worker of open.splice(0)) worker.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each([
  ["in a worker", () => useWorker(ChannelWorker)],
  ["on the page, without workers", () => useWorker(undefined)],
])("SecretWorker, %s", (_where, setUp) => {
  beforeEach(setUp);

  it("encrypts files into parts that open with the keys it made", async () => {
    const content = "content ".repeat(400_000);
    const onProgress = vi.fn();
    const worker = newWorker();

    const secret = await worker.seal([new File([content], "a.txt")], "bundle", "hunter2");
    const parts: Uint8Array[] = [];
    for (;;) {
      const part = await worker.nextPart(PART_SIZE, { onProgress });
      if (!part) break;
      expect(part.sha256).toMatch(/^[0-9a-f]{64}$/);
      parts.push(part.bytes);
    }

    expect(parts.slice(0, -1).every((part) => part.length === PART_SIZE)).toBe(true);
    const blob = Buffer.concat(parts);
    expect(blob.length).toBe(secret.totalSize);
    const progress = onProgress.mock.calls.map(([bytes]) => bytes);
    expect(progress.length).toBeGreaterThan(1);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));

    const reader = newWorker();
    expect(
      await reader.unlock(secret.encoded.shareSecret, {
        password: "hunter2",
        kdf: CURRENT_PASSWORD_KDF,
      }),
    ).toBe(secret.blobToken);
    const fetchRange = async (start: number, end: number) =>
      new Uint8Array(blob.subarray(start, end + 1));
    const bundle = await reader.open(blob.length, { fetchRange });
    expect(bundle.files.map((file) => file.name)).toEqual(["a.txt"]);
    const [{ blob: file }] = await reader.decryptFiles([0], undefined, { fetchRange });
    expect(await file.text()).toBe(content);

    const base = await KeySet.fromShareSecret(secret.encoded.shareSecret);
    expect(await base.decryptMeta(secret.encryptedMeta)).toMatchObject({
      type: "bundle",
      password_protected: true,
      password_kdf: CURRENT_PASSWORD_KDF,
    });
  });

  it("hands on a failed range as the error it is, and works again after it", async () => {
    const { blob, shareSecret, fetchRange } = await bundleOf({ "a.bin": "a".repeat(3_000_000) });
    const worker = newWorker();
    await worker.unlock(shareSecret);
    await worker.open(blob.length, { fetchRange });

    const failure = new ApiError(503, "storage unavailable");
    await expect(
      worker.decryptFiles([0], undefined, { fetchRange: () => Promise.reject(failure) }),
    ).rejects.toBe(failure);

    const [{ blob: file }] = await worker.decryptFiles([0], undefined, { fetchRange });
    expect(file.size).toBe(3_000_000);
  });

  it("derives a password the way it is told, also the way of older secrets", async () => {
    const worker = newWorker();
    const entry = { password: VECTOR_PASSWORD, kdf: "scrypt-14" } as const;
    expect(await worker.unlock(VECTOR_SHARE_SECRET, entry)).toBe(OLD_PASSWORD_BLOB_TOKEN);
    expect(await worker.unlock(VECTOR_SHARE_SECRET, { ...entry, kdf: "scrypt-17" })).not.toBe(
      OLD_PASSWORD_BLOB_TOKEN,
    );
  });

  it("reads a file in pieces", async () => {
    const content = "0123456789".repeat(200_000);
    const { blob, shareSecret, fetchRange } = await bundleOf({ "a.txt": "a", "b.txt": content });
    const worker = newWorker();
    await worker.unlock(shareSecret);
    await expect(worker.readFile(1, 0, 1, { fetchRange })).rejects.toThrow("no bundle is open");
    await worker.open(blob.length, { fetchRange });

    let text = "";
    for (let offset = 0; offset < content.length; offset += 700_000) {
      const length = Math.min(700_000, content.length - offset);
      text += Buffer.from(await worker.readFile(1, offset, length, { fetchRange })).toString();
    }
    expect(text === content).toBe(true);
  });

  it("ends a cancelled call at once, and keeps its ranges apart from the next", async () => {
    const { blob, shareSecret, fetchRange } = await bundleOf({
      "a.bin": "a".repeat(2_000_000),
      "b.bin": "b".repeat(2_000_000),
    });
    const worker = newWorker();
    await worker.unlock(shareSecret);
    await worker.open(blob.length, { fetchRange });

    const controller = new AbortController();
    let settleRange: (range: Uint8Array) => void = () => {};
    const asked = signalOnce();
    const cancelled = worker.decryptFiles([0], undefined, {
      signal: controller.signal,
      fetchRange: () => {
        asked.now();
        return new Promise((resolve) => {
          settleRange = resolve;
        });
      },
    });
    await asked.heard;
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });

    const next = worker.decryptFiles([1], undefined, { fetchRange });
    // The range of the cancelled call arrives late, and is nobody's.
    settleRange(new Uint8Array(1));
    const [{ blob: file }] = await next;
    expect(await file.text()).toBe("b".repeat(2_000_000));
  });

  it("passes on what the format library refuses, by its message", async () => {
    const { blob, shareSecret, fetchRange } = await bundleOf({ "a.txt": "a" });
    const worker = newWorker();
    await worker.unlock(shareSecret, { password: "not the password", kdf: CURRENT_PASSWORD_KDF });
    await expect(worker.open(blob.length, { fetchRange })).rejects.toBeInstanceOf(Error);
    await expect(worker.unlock("not a share secret")).rejects.toThrow(/share secret|base64/i);
  });

  it("takes no call that is already cancelled, and none once closed", async () => {
    const worker = newWorker();
    await expect(worker.nextPart(PART_SIZE, { signal: AbortSignal.abort() })).rejects.toMatchObject(
      { name: "AbortError" },
    );
    worker.close();
    await expect(worker.unlock("anything")).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("SecretWorker", () => {
  it("runs the module worker, and hands ranges over instead of copying them", async () => {
    useWorker(ChannelWorker);
    const { blob, shareSecret } = await bundleOf({ "a.txt": "content" });
    const ranges: Uint8Array[] = [];
    const worker = newWorker();
    await worker.unlock(shareSecret);
    await worker.open(blob.length, {
      fetchRange: async (start, end) => {
        ranges.push(blob.slice(start, end + 1));
        return ranges[0];
      },
    });

    const [thread] = ChannelWorker.all;
    expect(ChannelWorker.all).toHaveLength(1);
    expect(thread.url.pathname).toMatch(/secretWork\.worker\.ts$/);
    expect(thread.options).toEqual({ type: "module" });
    // Transferred: nothing of it is left here.
    expect(ranges.map((range) => range.length)).toEqual([0]);
  });

  it("stops the worker in the middle of its work when closed", async () => {
    useWorker(ChannelWorker);
    const { blob, shareSecret } = await bundleOf({ "a.txt": "content" });
    const worker = newWorker();
    await worker.unlock(shareSecret);
    const asked = signalOnce();
    const opening = worker.open(blob.length, {
      fetchRange: () => {
        asked.now();
        return new Promise(() => {});
      },
    });
    await asked.heard;

    worker.close();

    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    expect(ChannelWorker.all[0].terminated).toBe(true);
  });

  it("does the work on the page when the script can't be loaded", async () => {
    useWorker(SilentWorker);
    const { blob, shareSecret, blobToken, fetchRange } = await bundleOf({ "a.txt": "content" });
    const worker = newWorker();
    const unlocked = worker.unlock(shareSecret);
    ChannelWorker.all[0].onerror?.({});

    expect(await unlocked).toBe(blobToken);
    expect((await worker.open(blob.length, { fetchRange })).files).toHaveLength(1);
    expect(ChannelWorker.all[0].terminated).toBe(true);
    expect(ChannelWorker.all[0].received).toEqual([]);
  });

  it("does the work on the page when the worker can't be made or never starts", async () => {
    const { shareSecret, blobToken } = await bundleOf({ "a.txt": "content" });
    useWorker(
      class {
        constructor() {
          throw new Error("not allowed");
        }
      },
    );
    expect(await newWorker().unlock(shareSecret)).toBe(blobToken);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    useWorker(SilentWorker);
    const unlocked = newWorker().unlock(shareSecret);
    vi.advanceTimersByTime(WORKER_START_MS);
    expect(await unlocked).toBe(blobToken);
  });

  it("fails what runs when the worker breaks down later", async () => {
    useWorker(ChannelWorker);
    const { blob, shareSecret } = await bundleOf({ "a.txt": "content" });
    const worker = newWorker();
    await worker.unlock(shareSecret);
    const asked = signalOnce();
    const opening = worker.open(blob.length, {
      fetchRange: () => {
        asked.now();
        return new Promise(() => {});
      },
    });
    await asked.heard;

    ChannelWorker.all[0].onerror?.({});

    await expect(opening).rejects.toThrow("the worker stopped");
    await expect(worker.unlock(shareSecret)).rejects.toThrow("the worker stopped");
  });
});
