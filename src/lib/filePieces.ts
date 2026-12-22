import {
  BUNDLE_PIECE_SIZE,
  BUNDLE_PREFIX_LENGTH,
  type BundleEntry,
  type BundleRangeFetcher,
  type KeySet,
  SEALED_BUNDLE_CHUNK_SIZE,
} from "@secretli/format";

/** The file list's length in front of it, as FORMAT.md section 6 lays it out. */
const LIST_LENGTH_BYTES = 4;

/**
 * Reads files of an opened bundle piece by piece. The format library hands
 * over whole files only, and a large one should not be in memory at once.
 * This knows where the files lie (FORMAT.md sections 5 and 6); the library
 * opens every chunk.
 */
export class FilePieces {
  private readonly keySet: KeySet;
  private readonly prefix: Uint8Array;
  private readonly size: number;
  private readonly chunks: number;
  /** Where each file starts in the plaintext: they lie back to back after the list. */
  private readonly starts: number[] = [];

  /** head is the start of the bundle, at least its first chunk; files is its checked list. */
  constructor(keySet: KeySet, size: number, head: Uint8Array, files: readonly BundleEntry[]) {
    this.keySet = keySet;
    this.size = size;
    this.prefix = head.slice(0, BUNDLE_PREFIX_LENGTH);
    this.chunks = Math.ceil((size - BUNDLE_PREFIX_LENGTH) / SEALED_BUNDLE_CHUNK_SIZE);
    const first = this.decryptChunk(0, head.subarray(BUNDLE_PREFIX_LENGTH));
    const listLength = new DataView(first.buffer, first.byteOffset, LIST_LENGTH_BYTES).getUint32(0);
    let start = LIST_LENGTH_BYTES + listLength;
    for (const file of files) {
      this.starts.push(start);
      start += file.size;
    }
  }

  /**
   * Fetches and decrypts length bytes of a file from offset on, into a buffer
   * of their own. The caller stays within the file.
   */
  async read(
    index: number,
    offset: number,
    length: number,
    fetchRange: BundleRangeFetcher,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const from = this.starts[index] + offset;
    const firstChunk = Math.floor(from / BUNDLE_PIECE_SIZE);
    const lastChunk = Math.floor((from + length - 1) / BUNDLE_PIECE_SIZE);
    const start = chunkStart(firstChunk);
    const end = Math.min(chunkStart(lastChunk + 1), this.size);
    const sealed = await fetchRange(start, end - 1);
    if (sealed.length !== end - start) throw new Error("bundle range size mismatch");

    const piece = new Uint8Array(length);
    for (let chunk = firstChunk; chunk <= lastChunk; chunk++) {
      const plaintext = this.decryptChunk(chunk, sealed.subarray(chunkStart(chunk) - start));
      const at = chunk * BUNDLE_PIECE_SIZE - from;
      piece.set(plaintext.subarray(Math.max(0, -at), length - at), Math.max(0, at));
    }
    return piece;
  }

  /** Decrypts the chunk at the start of sealed. */
  private decryptChunk(index: number, sealed: Uint8Array): Uint8Array {
    const length = Math.min(SEALED_BUNDLE_CHUNK_SIZE, this.size - chunkStart(index));
    return this.keySet.decryptBundleChunk(
      this.prefix,
      index,
      index === this.chunks - 1,
      sealed.subarray(0, length),
    );
  }
}

function chunkStart(index: number): number {
  return BUNDLE_PREFIX_LENGTH + index * SEALED_BUNDLE_CHUNK_SIZE;
}
