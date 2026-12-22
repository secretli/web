import type { BundleEntry } from "@secretli/format";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chooseDiskFiles, DiskFile, isLargeFile, LARGE_FILE_BYTES } from "../diskFile";

function entry(index: number, name = `file-${index}.bin`, size = LARGE_FILE_BYTES): BundleEntry {
  return { index, name, type: "", size };
}

/** A file handle whose file takes what was written only when it is closed, as in a browser. */
function fakeHandle(contents = "") {
  const disk = { contents, removed: false };
  let written = "";
  const writable = {
    write: vi.fn(async (bytes: Uint8Array) => {
      written += new TextDecoder().decode(bytes);
    }),
    close: vi.fn(async () => {
      disk.contents = written;
    }),
    abort: vi.fn(async () => {}),
  };
  const handle = {
    createWritable: vi.fn(async () => writable),
    getFile: vi.fn(async () => new File([disk.contents], "chosen")),
    remove: vi.fn(async () => {
      disk.removed = true;
    }),
  };
  return { disk, writable, handle: handle as unknown as FileSystemFileHandle };
}

const bytes = (text: string) => new Uint8Array(new TextEncoder().encode(text));
const dismissed = () => new DOMException("The user aborted a request.", "AbortError");

function usePicker(picker: unknown) {
  vi.stubGlobal("showSaveFilePicker", picker);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("chooseDiskFiles", () => {
  it("asks for nothing without the dialog, and leaves every file to be saved from memory", async () => {
    expect(await chooseDiskFiles([entry(0)])).toEqual(new Map());
  });

  it("asks for each file in turn, by the name it is saved under", async () => {
    const picker = vi.fn(async () => fakeHandle().handle);
    usePicker(picker);

    const chosen = await chooseDiskFiles([entry(2, "a\u202e.bin"), entry(5, "b.bin")]);

    expect([...(chosen?.keys() ?? [])]).toEqual([2, 5]);
    expect(picker.mock.calls).toEqual([
      [{ suggestedName: "a_.bin" }],
      [{ suggestedName: "b.bin" }],
    ]);
  });

  it("gives up on all of them when one dialog is closed, and leaves no empty file", async () => {
    const first = fakeHandle();
    usePicker(vi.fn().mockResolvedValueOnce(first.handle).mockRejectedValueOnce(dismissed()));

    expect(await chooseDiskFiles([entry(0), entry(1), entry(2)])).toBeNull();

    expect(first.disk.removed).toBe(true);
  });

  it("leaves a file the browser won't ask about to be saved from memory", async () => {
    usePicker(
      vi
        .fn()
        .mockRejectedValueOnce(new DOMException("needs a user gesture", "SecurityError"))
        .mockResolvedValueOnce(fakeHandle().handle),
    );
    const chosen = await chooseDiskFiles([entry(0), entry(1)]);
    expect([...(chosen?.keys() ?? [])]).toEqual([1]);
  });
});

describe("DiskFile", () => {
  it("writes the pieces in order and puts the file in place at the end", async () => {
    const { disk, handle } = fakeHandle();
    const file = new DiskFile(handle);
    await file.write(bytes("one "));
    await file.write(bytes("two"));
    expect(disk.contents).toBe("");
    await file.finish();
    expect(disk.contents).toBe("one two");
  });

  it("removes what an unfinished download leaves, but no file with content", async () => {
    const partial = fakeHandle();
    const file = new DiskFile(partial.handle);
    await file.write(bytes("one"));
    await file.discard();
    expect(partial.writable.abort).toHaveBeenCalled();
    expect(partial.disk.removed).toBe(true);

    const existing = fakeHandle("something of the reader's");
    await new DiskFile(existing.handle).discard();
    expect(existing.disk.removed).toBe(false);
  });

  it("doesn't fail to discard, whatever state the file is in", async () => {
    const { writable, handle } = fakeHandle();
    writable.abort.mockRejectedValue(new TypeError("already errored"));
    vi.mocked(handle.getFile).mockRejectedValue(new DOMException("gone", "NotFoundError"));
    const file = new DiskFile(handle);
    await file.write(bytes("one"));
    await expect(file.discard()).resolves.toBeUndefined();
  });
});

it("takes 100 MiB for large", () => {
  expect(isLargeFile(entry(0, "a", 100 * 1024 * 1024 - 1))).toBe(false);
  expect(isLargeFile(entry(0, "a", 100 * 1024 * 1024))).toBe(true);
});
