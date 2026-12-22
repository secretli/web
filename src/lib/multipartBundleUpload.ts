import type { EncodedKeySet } from "@secretli/format";
import {
  ApiError,
  abortUploadSession,
  completeUploadSession,
  deleteSecret,
  type StartUploadSessionResponse,
  startUploadSession,
  uploadSessionPart,
  withTransientRetry,
} from "./api";
import type { SecretWork } from "./secretWork";
import { SecretWorker } from "./secretWorker";

export const MULTIPART_UPLOAD_CONCURRENCY = 3;

export class UploadCancelledError extends Error {
  constructor() {
    super("upload cancelled");
    this.name = "UploadCancelledError";
  }
}

export interface MultipartBundleUploadParams {
  readonly files: File[];
  /** Recorded in the encrypted metadata so the reader knows how to present it. */
  readonly secretType: "text" | "bundle";
  /** Empty when the link needs no password. */
  readonly password: string;
  readonly expiration: string;
  readonly burnAfterRead: boolean;
  readonly onProgress?: (progress: MultipartUploadProgress) => void;
  /** Cancels the upload; the server session is aborted. */
  readonly signal?: AbortSignal;
}

/**
 * Where an upload stands, in bytes of the encrypted bundle. They always nest:
 * uploadedBytes <= sentBytes <= encryptedBytes <= totalBytes.
 */
export interface MultipartUploadProgress {
  /** The whole encrypted bundle, padding included. */
  readonly totalBytes: number;
  /** Read and encrypted so far: what is still to read is totalBytes minus this. */
  readonly encryptedBytes: number;
  /** Handed to the network so far, parts still on their way included. */
  readonly sentBytes: number;
  /** Confirmed by the server: parts it has stored. */
  readonly uploadedBytes: number;
  readonly uploadedParts: number;
  /** A part failed for a moment and is being sent again. */
  readonly retrying: boolean;
}

/** How often progress is reported at most while bytes trickle in, in ms. */
const PROGRESS_INTERVAL_MS = 100;

export interface MultipartBundleUploadResult {
  readonly expires_at: string;
  readonly encoded: EncodedKeySet;
  readonly deletionToken: string;
}

/**
 * Encrypts the files as one stream, chunk by chunk, and uploads it in parts
 * of exactly the size the server asks for, so neither side ever holds the
 * whole bundle in memory and the parts' sizes say nothing about the files.
 * The keys are made for this upload and the encryption runs in a worker,
 * which ends with it. A failed upload is simply started again with fresh
 * keys; nothing about an attempt is persisted.
 */
export async function uploadMultipartBundle(
  params: MultipartBundleUploadParams,
): Promise<MultipartBundleUploadResult> {
  if (params.files.length === 0) {
    throw new Error("bundle must contain at least one file");
  }
  const { signal } = params;
  throwIfCancelled(signal);

  const work = new SecretWorker();
  const stopWork = () => work.close();
  signal?.addEventListener("abort", stopWork, { once: true });
  let encoded: EncodedKeySet | undefined;
  let session: StartUploadSessionResponse | undefined;

  try {
    const secret = await work.seal(params.files, params.secretType, params.password);
    encoded = secret.encoded;
    session = await startUploadSession(
      {
        public_id: encoded.publicID,
        metadata_token: encoded.metadataToken,
        blob_token: secret.blobToken,
        deletion_token: encoded.deletionToken,
        encrypted_meta: secret.encryptedMeta,
        expiration: params.expiration,
        burn_after_read: params.burnAfterRead,
        blob_size: secret.totalSize,
      },
      signal,
    );
    await encryptAndUploadParts(params, work, secret.totalSize, session);
    throwIfCancelled(signal);
    // The server answers a repeated complete with the same result, so a
    // transient failure here must not throw the whole upload away.
    const { session_id, upload_token } = session;
    const response = await withTransientRetry(
      () => completeUploadSession(session_id, upload_token, signal),
      signal,
    );
    return {
      expires_at: response.expires_at,
      encoded,
      deletionToken: encoded.deletionToken,
    };
  } catch (err) {
    // Whatever went wrong, the partial upload is useless: release it, without
    // making anyone wait for a server that may not be there.
    if (session && encoded) void releaseQuietly(session, encoded);
    if (signal?.aborted || err instanceof UploadCancelledError) {
      throw new UploadCancelledError();
    }
    throw err;
  } finally {
    signal?.removeEventListener("abort", stopWork);
    work.close();
  }
}

async function encryptAndUploadParts(
  params: MultipartBundleUploadParams,
  work: SecretWork,
  totalBytes: number,
  session: StartUploadSessionResponse,
) {
  const uploader = new UploadQueue(MULTIPART_UPLOAD_CONCURRENCY, params.signal);
  try {
    await encryptAndQueueParts(params, work, totalBytes, session, uploader);
  } finally {
    // After a failure (including one while encrypting), parts still in flight
    // are pointless; after success nothing is left running.
    uploader.close();
  }
}

async function encryptAndQueueParts(
  params: MultipartBundleUploadParams,
  work: SecretWork,
  totalBytes: number,
  session: StartUploadSessionResponse,
  uploader: UploadQueue,
) {
  let encryptedBytes = 0;
  let uploadedBytes = 0;
  let uploadedPartCount = 0;
  // Bytes sent of each part still on its way, and the parts being retried.
  const sending = new Map<number, number>();
  const retrying = new Set<number>();
  let lastReport = 0;

  // Bytes trickle in by the kilobyte; the steps that matter (a part stored,
  // a retry) report at once, the rest at most every PROGRESS_INTERVAL_MS.
  const reportProgress = (force: boolean) => {
    if (!params.onProgress) return;
    const now = Date.now();
    if (!force && now - lastReport < PROGRESS_INTERVAL_MS) return;
    lastReport = now;
    let inFlight = 0;
    for (const sent of sending.values()) inFlight += sent;
    params.onProgress({
      totalBytes,
      encryptedBytes,
      sentBytes: uploadedBytes + inFlight,
      uploadedBytes,
      uploadedParts: uploadedPartCount,
      retrying: retrying.size > 0,
    });
  };
  reportProgress(true);

  const onEncrypted = (bytes: number) => {
    encryptedBytes = Math.max(encryptedBytes, bytes);
    reportProgress(false);
  };

  // Every part but the last is exactly part_size, cut wherever chunks begin
  // and end: part n starts at (n - 1) * part_size.
  let partNumber = 1;
  let offset = 0;
  for (;;) {
    const sealed = await work.nextPart(session.part_size, { onProgress: onEncrypted });
    if (!sealed) break;
    // Stop encrypting as soon as any part has failed for good.
    uploader.throwIfFailed();

    const number = partNumber;
    const partOffset = offset;
    const { bytes, sha256 } = sealed;
    const part = new Blob([bytes], { type: "application/octet-stream" });
    partNumber++;
    offset += bytes.length;
    onEncrypted(offset);

    throwIfCancelled(params.signal);
    // Waits while the queue is full, so encryption never runs far ahead.
    await uploader.schedule(async (signal) => {
      sending.set(number, 0);
      try {
        const uploaded = await withTransientRetry(
          () => {
            // Retrying covers only the wait: once the part goes out again,
            // its progress shows that.
            if (retrying.delete(number)) reportProgress(true);
            return uploadSessionPart(
              session.session_id,
              session.upload_token,
              number,
              partOffset,
              part,
              sha256,
              signal,
              (sent) => {
                sending.set(number, sent);
                reportProgress(false);
              },
            );
          },
          signal,
          () => {
            // What the failed attempt sent counts for nothing: it starts over.
            sending.set(number, 0);
            retrying.add(number);
            reportProgress(true);
          },
        );
        uploadedBytes += uploaded.size;
        uploadedPartCount++;
      } finally {
        sending.delete(number);
        retrying.delete(number);
      }
      reportProgress(true);
    });
  }
  if (offset !== totalBytes) {
    throw new Error("bundle size mismatch");
  }

  await uploader.drain();
}

/**
 * Best-effort abort; the server reaps expired sessions on its own anyway. An
 * upload that did complete, its answer lost or no longer waited for, is a
 * secret nobody has the link to: that is deleted.
 */
async function releaseQuietly(session: StartUploadSessionResponse, encoded: EncodedKeySet) {
  try {
    await abortUploadSession(session.session_id, session.upload_token);
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 409) return;
    await deleteSecret(encoded.publicID, encoded.metadataToken, encoded.deletionToken).catch(
      () => {},
    );
  }
}

/**
 * Runs part uploads with bounded concurrency. The first failure is kept and
 * aborts the uploads still running; the caller sees it on its next schedule(),
 * throwIfFailed() or drain(), so a failed part can never go unnoticed.
 */
class UploadQueue {
  private readonly inFlight = new Set<Promise<void>>();
  private readonly concurrency: number;
  private readonly controller = new AbortController();
  private failure: { error: unknown } | undefined;

  /** Cancelling the upload aborts every part still in flight. */
  constructor(concurrency: number, cancel?: AbortSignal) {
    this.concurrency = concurrency;
    if (cancel?.aborted) {
      this.controller.abort();
    }
    // Tied to the queue's own signal, so the listener goes away with it.
    cancel?.addEventListener("abort", () => this.controller.abort(), {
      once: true,
      signal: this.controller.signal,
    });
  }

  /** Aborts whatever is still running and detaches from the cancel signal. */
  close() {
    this.controller.abort();
  }

  async schedule(task: (signal: AbortSignal) => Promise<void>) {
    this.throwIfFailed();
    while (this.inFlight.size >= this.concurrency) {
      await Promise.race(this.inFlight);
      this.throwIfFailed();
    }
    // Queued promises never reject: a failure is recorded instead, so it is
    // reported exactly once and never becomes an unhandled rejection.
    const promise = task(this.controller.signal)
      .catch((error: unknown) => this.fail(error))
      .finally(() => {
        this.inFlight.delete(promise);
      });
    this.inFlight.add(promise);
  }

  throwIfFailed() {
    if (this.failure) {
      throw this.failure.error;
    }
  }

  async drain() {
    await Promise.all(this.inFlight);
    this.throwIfFailed();
  }

  private fail(error: unknown) {
    // Only the first failure matters; the rest are the aborts it caused.
    if (this.failure) return;
    this.failure = { error };
    this.controller.abort();
  }
}

function throwIfCancelled(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new UploadCancelledError();
  }
}
