import type { BundleEntry } from "@secretli/format";
import { downloadName } from "./fileNames";

/**
 * From this size on, a file is read in pieces, and written to the disk piece
 * by piece where the browser can: whole in memory it may be more than a tab
 * gets.
 */
export const LARGE_FILE_BYTES = 100 * 1024 * 1024;

export function isLargeFile(file: BundleEntry): boolean {
  return file.size >= LARGE_FILE_BYTES;
}

/** Only Chromium has this picker so far, and TypeScript's DOM types lack it. */
interface WindowWithPicker {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
}

/** A file on the reader's disk, chosen by them and written as its content arrives. */
export class DiskFile {
  private readonly handle: FileSystemFileHandle & { remove?: () => Promise<void> };
  private writable?: FileSystemWritableFileStream;

  constructor(handle: FileSystemFileHandle) {
    this.handle = handle;
  }

  async write(bytes: Uint8Array<ArrayBuffer>) {
    this.writable ??= await this.handle.createWritable();
    await this.writable.write(bytes);
  }

  /** Puts what was written in place; before this, the file on the disk is empty. */
  async finish() {
    await this.writable?.close();
  }

  /** Leaves nothing of an unfinished file behind. Never fails: there is nothing more to do. */
  async discard() {
    await this.writable?.abort().catch(() => {});
    try {
      // The picker created the file empty. One that has content isn't ours.
      if ((await this.handle.getFile()).size === 0) await this.handle.remove?.();
    } catch {
      // Gone already, or no longer allowed.
    }
  }
}

/**
 * Asks where to save each of these files, before anything of them is read: a
 * browser shows the dialog only right after a click. Files it won't ask
 * about are missing in the answer, all of them where there is no such dialog.
 * Null if the reader closed one: then they want none of the download.
 */
export async function chooseDiskFiles(
  files: readonly BundleEntry[],
): Promise<Map<number, DiskFile> | null> {
  const chosen = new Map<number, DiskFile>();
  const picking = window as WindowWithPicker;
  if (!picking.showSaveFilePicker) return chosen;
  for (const file of files) {
    try {
      const handle = await picking.showSaveFilePicker({ suggestedName: downloadName(file.name) });
      chosen.set(file.index, new DiskFile(handle));
    } catch (err) {
      if (!(err instanceof DOMException) || err.name !== "AbortError") continue;
      await Promise.all([...chosen.values()].map((diskFile) => diskFile.discard()));
      return null;
    }
  }
  return chosen;
}
