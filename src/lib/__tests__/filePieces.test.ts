import {
  BUNDLE_PIECE_SIZE,
  createStreamBundle,
  KeySet,
  openBundle,
  SMALL_BUNDLE_CACHE_BYTES,
} from "@secretli/format";
import { describe, expect, it, vi } from "vitest";
import { FilePieces } from "../filePieces";

/** Bytes that differ from place to place, so that a shifted read shows. */
function patterned(size: number, seed: number): Uint8Array<ArrayBuffer> {
  return Uint8Array.from({ length: size }, (_, i) => (i * 31 + (i >> 8) + seed) % 256);
}

async function openPieces(contents: Uint8Array<ArrayBuffer>[], names = "file") {
  const keySet = await KeySet.generateRandom();
  const { blob } = await createStreamBundle(
    contents.map((content, i) => new File([content], `${names}-${i}.bin`)),
    keySet,
  );
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const fetchRange = vi.fn(async (start: number, end: number) => bytes.slice(start, end + 1));
  const bundle = await openBundle(fetchRange, keySet, bytes.length);
  const head = bytes.slice(0, SMALL_BUNDLE_CACHE_BYTES);
  fetchRange.mockClear();
  return {
    bundle,
    fetchRange,
    size: bytes.length,
    pieces: new FilePieces(keySet, bytes.length, head, bundle.files),
  };
}

describe("FilePieces", () => {
  it("reads what the format library reads, wherever a file and a piece begin and end", async () => {
    const contents = [
      patterned(BUNDLE_PIECE_SIZE * 3 + 17, 1),
      patterned(0, 2),
      patterned(5, 3),
      // Ends the bundle, in a last chunk that padding may fill up.
      patterned(BUNDLE_PIECE_SIZE * 20 - 1, 4),
    ];
    const { bundle, pieces, fetchRange } = await openPieces(contents);

    for (const [index, content] of contents.entries()) {
      const whole = new Uint8Array(await (await bundle.decryptFile(index)).arrayBuffer());
      expect(whole).toEqual(content);
      for (const step of [content.length, BUNDLE_PIECE_SIZE, BUNDLE_PIECE_SIZE * 4 + 1]) {
        for (let offset = 0; offset < content.length; offset += step) {
          const length = Math.min(step, content.length - offset);
          const piece = await pieces.read(index, offset, length, fetchRange);
          expect(Buffer.compare(piece, content.subarray(offset, offset + length))).toBe(0);
          // A buffer of its own: it is transferred to the page.
          expect(piece.buffer.byteLength).toBe(length);
        }
      }
    }
  });

  it("finds the files behind a list longer than a chunk", async () => {
    const contents = Array.from({ length: 1500 }, (_, i) => patterned(3, i));
    const { pieces, fetchRange } = await openPieces(contents, "a rather long name ".repeat(4));
    expect(await pieces.read(1499, 1, 2, fetchRange)).toEqual(contents[1499].slice(1));
  });

  it("asks for no more than the chunks a piece touches", async () => {
    const { pieces, fetchRange } = await openPieces([patterned(BUNDLE_PIECE_SIZE * 30, 1)]);
    await pieces.read(0, BUNDLE_PIECE_SIZE * 20, 10, fetchRange);
    const [[start, end]] = fetchRange.mock.calls;
    expect(fetchRange).toHaveBeenCalledTimes(1);
    expect(end + 1 - start).toBe(BUNDLE_PIECE_SIZE + 16);
  });

  it("refuses a range that is too short or was changed", async () => {
    const { pieces, fetchRange } = await openPieces([patterned(BUNDLE_PIECE_SIZE * 2, 1)]);
    await expect(
      pieces.read(0, 0, 10, async (start, end) => (await fetchRange(start, end)).slice(1)),
    ).rejects.toThrow("bundle range size mismatch");
    await expect(
      pieces.read(0, 0, 10, async (start, end) => {
        const range = await fetchRange(start, end);
        range[100] ^= 1;
        return range;
      }),
    ).rejects.toThrow();
  });
});
