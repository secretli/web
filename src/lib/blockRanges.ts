import { type BundleRangeFetcher, MAX_BUNDLE_COALESCED_PLAINTEXT_BYTES } from "@secretli/format";

export const BLOCK_BYTES = MAX_BUNDLE_COALESCED_PLAINTEXT_BYTES;

/**
 * Reads a bundle of this size in blocks that lie at the same places in every
 * bundle, whatever ranges are asked for. A download of everything is put
 * together from several reads, each beginning where a file does: fetched as
 * they are, they would tell the server where the files lie. Made for one
 * download from front to back: only the last block is kept.
 */
export function inBlocks(fetchRange: BundleRangeFetcher, size: number): BundleRangeFetcher {
  let held = -1;
  let block: Uint8Array = new Uint8Array(0);

  return async (start, end) => {
    const range = new Uint8Array(end + 1 - start);
    for (let index = Math.floor(start / BLOCK_BYTES); index * BLOCK_BYTES <= end; index++) {
      const from = index * BLOCK_BYTES;
      if (index !== held) {
        const to = Math.min(from + BLOCK_BYTES, size);
        block = await fetchRange(from, to - 1);
        if (block.length !== to - from) throw new Error("bundle range size mismatch");
        held = index;
      }
      range.set(
        block.subarray(Math.max(0, start - from), end + 1 - from),
        Math.max(0, from - start),
      );
    }
    return range;
  };
}
