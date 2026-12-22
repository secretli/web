import {
  type BundleEntry,
  type BundleRangeFetcher,
  CURRENT_PASSWORD_KDF,
  cutIntoParts,
  type DecryptedEntry,
  type EncodedKeySet,
  encryptStream,
  KeySet,
  type OpenedBundle,
  openBundle,
  type PasswordKdf,
  planStream,
  type SecretMeta,
  sha256Hex,
} from "@secretli/format";
import { FilePieces } from "./filePieces";

/** A new secret, as far as it exists before its content is encrypted. */
export interface NewSecret {
  readonly encoded: EncodedKeySet;
  /** Not the one in encoded when there is a password: it opens the content. */
  readonly blobToken: string;
  readonly encryptedMeta: string;
  /** The exact size of the encrypted bundle, padding included. */
  readonly totalSize: number;
}

export interface SealedPart {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly sha256: string;
}

export interface BundleContents {
  readonly files: readonly BundleEntry[];
  /** The plaintext size of every file together. */
  readonly totalSize: number;
}

/** A password and how the secret's metadata says it is derived. */
export interface PasswordEntry {
  readonly password: string;
  readonly kdf: PasswordKdf;
}

/** What a call needs from the page, and what it tells it, while it runs. */
export interface WorkHelp {
  /** Reads a range of the encrypted bundle: only the page talks to the server. */
  readonly fetchRange?: BundleRangeFetcher;
  /** Told how many bytes are done so far. */
  readonly onProgress?: (bytes: number) => void;
}

/**
 * The heavy part of making or opening one secret: deriving its keys from a
 * password, encrypting and decrypting. A page makes a secret with seal and
 * nextPart, or opens one with unlock, open and then decryptFiles or readFile.
 */
export interface SecretWork {
  /** Draws the keys of a new secret and lays out its bundle. */
  seal(files: readonly File[], type: SecretMeta["type"], password: string): Promise<NewSecret>;
  /**
   * Encrypts the next part of the bundle, partSize bytes long unless it is
   * the last; null after that. Every call gives the same size. Only the part
   * asked for is encrypted, so the work never runs ahead of the network.
   */
  nextPart(partSize: number, help?: WorkHelp): Promise<SealedPart | null>;

  /** Derives the keys that open a secret, and returns its blob token. */
  unlock(shareSecret: string, entry?: PasswordEntry): Promise<string>;
  /** Reads the file list of a bundle of this size, with the keys of unlock. */
  open(size: number, help: WorkHelp): Promise<BundleContents>;
  /** Decrypts these files of the opened bundle; see OpenedBundle.decryptFiles. */
  decryptFiles(
    indices: readonly number[],
    maxCoalescedPlaintextBytes: number | undefined,
    help: WorkHelp,
  ): Promise<DecryptedEntry[]>;
  /** Decrypts length bytes of one file of the opened bundle, from offset on. */
  readFile(
    index: number,
    offset: number,
    length: number,
    help: WorkHelp,
  ): Promise<Uint8Array<ArrayBuffer>>;
}

/** How often encrypting tells how far it is. */
const PROGRESS_STEP_BYTES = 1024 * 1024;

const noRanges: BundleRangeFetcher = () => Promise.reject(new Error("no way to read ranges"));

/** SecretWork on the thread that calls it, by @secretli/format. */
export class DirectSecretWork implements SecretWork {
  private stream?: AsyncGenerator<Uint8Array>;
  private parts?: AsyncGenerator<Uint8Array>;
  private keySet?: KeySet;
  private bundle?: OpenedBundle;
  private pieces?: FilePieces;
  /** The help of the call that runs: a bundle and a stream outlive a call. */
  private help: WorkHelp = {};
  /** The last read, which the next one waits for: they share the help. */
  private reading: Promise<unknown> = Promise.resolve();

  async seal(
    files: readonly File[],
    type: SecretMeta["type"],
    password: string,
  ): Promise<NewSecret> {
    // Planned from names and sizes alone: the exact size is known up front.
    const plan = planStream(files);
    const baseKeySet = await KeySet.generateRandom();
    const encoded = baseKeySet.getEncoded();
    const bundleKeySet = password
      ? await KeySet.fromShareSecret(encoded.shareSecret, password, CURRENT_PASSWORD_KDF)
      : baseKeySet;
    this.stream = encryptStream(plan, files, bundleKeySet);
    return {
      encoded,
      blobToken: bundleKeySet.getEncoded().blobToken,
      // The files' names are only in the bundle; the envelope pads itself.
      // With a password it names the derivation used above.
      encryptedMeta: await baseKeySet.encryptMeta(
        password
          ? { type, password_protected: true, password_kdf: CURRENT_PASSWORD_KDF }
          : { type, password_protected: false },
      ),
      totalSize: plan.totalSize,
    };
  }

  async nextPart(partSize: number, help: WorkHelp = {}): Promise<SealedPart | null> {
    if (!this.stream) throw new Error("nothing to encrypt");
    this.help = help;
    this.parts ??= cutIntoParts(this.counted(this.stream), partSize);
    const { done, value } = await this.parts.next();
    if (done) return null;
    // cutIntoParts puts each part into a buffer of its own.
    return { bytes: value as Uint8Array<ArrayBuffer>, sha256: await sha256Hex(value) };
  }

  async unlock(shareSecret: string, entry?: PasswordEntry): Promise<string> {
    this.keySet = entry
      ? await KeySet.fromShareSecret(shareSecret, entry.password, entry.kdf)
      : await KeySet.fromShareSecret(shareSecret);
    return this.keySet.getEncoded().blobToken;
  }

  open(size: number, help: WorkHelp): Promise<BundleContents> {
    return this.read(help, async () => {
      if (!this.keySet) throw new Error("not unlocked");
      // The first range is the start of the bundle.
      let head: Uint8Array | undefined;
      const fetchRange: BundleRangeFetcher = async (start, end) => {
        const range = await (this.help.fetchRange ?? noRanges)(start, end);
        head ??= range;
        return range;
      };
      // Opening fetches a small bundle whole, and the opened bundle keeps what
      // it fetched, so nothing is fetched twice.
      this.bundle = await openBundle(fetchRange, this.keySet, size);
      this.pieces = new FilePieces(this.keySet, size, head ?? new Uint8Array(0), this.bundle.files);
      return { files: this.bundle.files, totalSize: this.bundle.totalSize };
    });
  }

  decryptFiles(
    indices: readonly number[],
    maxCoalescedPlaintextBytes: number | undefined,
    help: WorkHelp,
  ): Promise<DecryptedEntry[]> {
    return this.read(help, async () => {
      if (!this.bundle) throw new Error("no bundle is open");
      return this.bundle.decryptFiles(indices, {
        maxCoalescedPlaintextBytes,
        onProgress: ({ decryptedBytes }) => help.onProgress?.(decryptedBytes),
      });
    });
  }

  readFile(
    index: number,
    offset: number,
    length: number,
    help: WorkHelp,
  ): Promise<Uint8Array<ArrayBuffer>> {
    return this.read(help, async () => {
      if (!this.pieces) throw new Error("no bundle is open");
      return this.pieces.read(index, offset, length, help.fetchRange ?? noRanges);
    });
  }

  /**
   * Runs one read after the other. One that was cancelled ends at its next
   * range, which it no longer gets; until then it must not take ranges from
   * the read that follows it.
   */
  private read<T>(help: WorkHelp, work: () => Promise<T>): Promise<T> {
    const result = this.reading.then(() => {
      this.help = help;
      return work();
    });
    this.reading = result.catch(() => {});
    return result;
  }

  private async *counted(stream: AsyncIterable<Uint8Array>) {
    let encrypted = 0;
    let told = 0;
    for await (const bytes of stream) {
      encrypted += bytes.length;
      if (encrypted - told >= PROGRESS_STEP_BYTES) {
        told = encrypted;
        this.help.onProgress?.(encrypted);
      }
      yield bytes;
    }
  }
}
