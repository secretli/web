import { describe, expect, it, vi } from "vitest";
import { BLOCK_BYTES, inBlocks } from "../blockRanges";

const SIZE = 2 * BLOCK_BYTES + 1000;
const bundle = Uint8Array.from({ length: SIZE }, (_, i) => (i * 7 + (i >> 12)) % 256);

function server() {
  return vi.fn(async (start: number, end: number) => bundle.slice(start, end + 1));
}

describe("inBlocks", () => {
  it("answers every range, and asks for the same blocks wherever the ranges begin", async () => {
    for (const cuts of [
      [0, SIZE],
      [100, 5_000_000, BLOCK_BYTES, BLOCK_BYTES + 1, SIZE],
      [BLOCK_BYTES - 1, BLOCK_BYTES + 5, SIZE - 3, SIZE],
    ]) {
      const fetchRange = server();
      const read = inBlocks(fetchRange, SIZE);
      for (let i = 1; i < cuts.length; i++) {
        const range = await read(cuts[i - 1], cuts[i] - 1);
        expect(Buffer.compare(range, bundle.subarray(cuts[i - 1], cuts[i]))).toBe(0);
      }
      expect(fetchRange.mock.calls).toEqual([
        [0, BLOCK_BYTES - 1],
        [BLOCK_BYTES, 2 * BLOCK_BYTES - 1],
        [2 * BLOCK_BYTES, SIZE - 1],
      ]);
    }
  });

  it("asks again for a block that failed", async () => {
    const fetchRange = server();
    fetchRange.mockRejectedValueOnce(new Error("offline"));
    const read = inBlocks(fetchRange, SIZE);
    await expect(read(0, 9)).rejects.toThrow("offline");
    expect(await read(0, 9)).toEqual(bundle.slice(0, 10));
  });

  it("refuses a block that is too short", async () => {
    const read = inBlocks(async () => new Uint8Array(5), SIZE);
    await expect(read(0, 9)).rejects.toThrow("bundle range size mismatch");
  });
});
