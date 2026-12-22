import { downloadBatches, MAX_BATCH_BYTES } from "../downloadBatches";

const MIB = 1024 * 1024;

function batchesOf(...sizes: number[]): number[][] {
  const files = sizes.map((size, index) => ({ index, name: `${index}`, type: "", size }));
  return downloadBatches(files).map((batch) => batch.map((file) => file.index));
}

describe("downloadBatches", () => {
  it("reads small files together", () => {
    expect(batchesOf(1, 0, 2 * MIB)).toEqual([[0, 1, 2]]);
  });

  it("starts another batch where the files no longer fit one request", () => {
    expect(batchesOf(30 * MIB, 30 * MIB, 30 * MIB, 1)).toEqual([
      [0, 1],
      [2, 3],
    ]);
    expect(batchesOf(MAX_BATCH_BYTES, 1)).toEqual([[0], [1]]);
  });

  it("gives a larger file a batch of its own", () => {
    expect(batchesOf(1, 500 * MIB, 1, 1)).toEqual([[0], [1], [2, 3]]);
  });

  it("has nothing to read for no files", () => {
    expect(batchesOf()).toEqual([]);
  });
});
