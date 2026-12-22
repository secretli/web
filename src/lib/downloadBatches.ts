import {
  BUNDLE_PIECE_SIZE,
  type BundleEntry,
  DOWNLOAD_ALL_BUNDLE_COALESCED_PLAINTEXT_BYTES,
} from "@secretli/format";

/**
 * The most a batch holds: what one request fetches when everything is
 * downloaded, less a chunk, since a batch may begin and end within one.
 */
export const MAX_BATCH_BYTES = DOWNLOAD_ALL_BUNDLE_COALESCED_PLAINTEXT_BYTES - BUNDLE_PIECE_SIZE;

/**
 * Splits a download of several files into batches read one after another, in
 * order. The library hands over the files of a read all at once or not at
 * all, so reading in batches keeps every finished one when a later one fails,
 * for no more requests than reading them together. A larger file is a batch
 * of its own.
 */
export function downloadBatches(files: readonly BundleEntry[]): BundleEntry[][] {
  const batches: BundleEntry[][] = [];
  let room = 0;
  for (const file of files) {
    if (batches.length === 0 || file.size > room) {
      batches.push([]);
      room = MAX_BATCH_BYTES;
    }
    batches[batches.length - 1].push(file);
    room -= file.size;
  }
  return batches;
}
