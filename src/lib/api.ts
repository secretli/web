import { wait } from "./wait";

export class ApiError extends Error {
  readonly status: number;
  readonly requestId?: string;
  /** The server's Retry-After header, for callers that retry. */
  readonly retryAfter?: string;
  /** Structured details from the error body, such as why a transfer ended. */
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    status: number,
    message: string,
    requestId?: string,
    retryAfter?: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(requestId ? `${message} (request id: ${requestId})` : message);
    this.name = "ApiError";
    this.status = status;
    this.requestId = requestId;
    this.retryAfter = retryAfter;
    this.details = details;
  }
}

export const MAX_TRANSIENT_ATTEMPTS = 3;
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * How long a transfer waits in all for a failure to pass before it gives up:
 * long enough for a lost Wi-Fi or a restarting server. Only the waiting
 * counts; how long the tries themselves take says nothing about the network.
 */
export const TRANSFER_PATIENCE_MS = 30_000;
const FIRST_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 8_000;

/**
 * Whether a failed request is worth retrying: network failures, server
 * errors and rate limiting. Client errors (4xx) are deterministic and must
 * surface immediately.
 */
export function isTransientStatus(status: number): boolean {
  return status === 0 || status === 429 || status >= 500;
}

/** The wait a Retry-After header (seconds) asks for, up to a cap, if it can be read. */
function retryAfterMs(header?: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number.parseInt(header, 10);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

/**
 * Delay before retrying a transient failure, honouring Retry-After (seconds)
 * from rate-limit responses up to a cap.
 */
export function retryDelayMs(attempt: number, retryAfterHeader?: string | null): number {
  return retryAfterMs(retryAfterHeader) ?? 250 * attempt;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

async function doFetch(url: string, init: RequestInit, requestID: string): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    if (isAbortError(err)) throw err;
    throw new ApiError(0, "Network error — please check your connection", requestID);
  }
}

/**
 * Reads a response body. A connection lost after the headers arrived rejects
 * with a TypeError; report it as the network failure it is, so callers retry
 * it instead of treating it as an unexpected error.
 */
async function readBody<T>(read: () => Promise<T>, requestID: string): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof TypeError) {
      throw new ApiError(0, "Network error — please check your connection", requestID);
    }
    throw err;
  }
}

async function request<T>(url: string, init: RequestInit): Promise<T> {
  const { requestID, init: requestInit } = withRequestID(init);
  const res = await doFetch(url, requestInit, requestID);

  if (!res.ok) {
    throw await apiErrorFromResponse(res, requestID);
  }

  if (res.status === 204) return undefined as T;
  return readBody(() => res.json(), requestID);
}

/**
 * Runs a request of a transfer, again and again while it fails for a moment:
 * network failures, rate limiting and server errors. The waits between the
 * tries double up to MAX_BACKOFF_MS, or are as long as the server asks if
 * that is longer, until TRANSFER_PATIENCE_MS have been waited; three tries it
 * always gets. Client errors are final. onRetry hears of each failure that
 * will be retried.
 */
export async function withTransientRetry<T>(
  attempt: () => Promise<T>,
  signal?: AbortSignal,
  onRetry?: () => void,
): Promise<T> {
  let waited = 0;
  for (let attempts = 1; ; attempts++) {
    signal?.throwIfAborted();
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof ApiError) || !isTransientStatus(err.status)) throw err;
      if (waited >= TRANSFER_PATIENCE_MS && attempts >= MAX_TRANSIENT_ATTEMPTS) throw err;
      onRetry?.();
      const backoff = Math.min(FIRST_BACKOFF_MS * 2 ** (attempts - 1), MAX_BACKOFF_MS);
      const ms = Math.max(backoff, retryAfterMs(err.retryAfter) ?? 0);
      waited += ms;
      await wait(ms, signal);
    }
  }
}

// --- Retrieval sessions and ranges ---

export interface RetrievalSessionResponse {
  session_token: string;
  blob_size: number;
  /** When the session ends, unless reading moves its end (see RangeOptions). */
  expires_at: string;
  burn_after_read: boolean;
}

export interface RangeOptions {
  readonly signal?: AbortSignal;
  /**
   * Told the session's new end with every range: reading keeps the session
   * open. A server that doesn't move it doesn't say so either, and the end in
   * the opening's answer stands.
   */
  readonly onSessionExpiry?: (expiresAt: string) => void;
  /** Told that the range failed for a moment and is asked for again. */
  readonly onRetry?: () => void;
}

/**
 * Opens a secret for reading, as the session whose token the caller chose:
 * repeating the request with the same token gets the same session, so a lost
 * answer is asked for again. A server that doesn't know X-Session-Token
 * ignores it: use the token in the answer. The owner's deletion token, when
 * there is one, tells the server that the owner is looking rather than a
 * recipient getting it.
 */
export function startRetrievalSession(
  publicID: string,
  blobToken: string,
  sessionToken: string,
  deletionToken?: string,
  signal?: AbortSignal,
): Promise<RetrievalSessionResponse> {
  const headers: Record<string, string> = {
    "X-Blob-Token": blobToken,
    "X-Session-Token": sessionToken,
  };
  if (deletionToken) headers["X-Deletion-Token"] = deletionToken;
  return withTransientRetry(
    () =>
      request(`/api/v1/secrets/${publicID}/retrieval-session`, { method: "POST", headers, signal }),
    signal,
  );
}

/**
 * Reads the bytes from start to end, both inclusive. A gigabyte download is
 * hundreds of range requests; one transient failure must not throw the whole
 * transfer away.
 */
export function retrieveSecretRange(
  publicID: string,
  sessionToken: string,
  start: number,
  end: number,
  { signal, onSessionExpiry, onRetry }: RangeOptions = {},
): Promise<Uint8Array> {
  return withTransientRetry(
    async () => {
      const { requestID, init } = withRequestID({
        method: "GET",
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          Range: `bytes=${start}-${end}`,
        },
        signal,
      });
      const res = await doFetch(`/api/v1/secrets/${publicID}/blob`, init, requestID);
      if (!res.ok) throw await apiErrorFromResponse(res, requestID);
      if (res.status !== 206) {
        throw new ApiError(
          res.status,
          `Expected partial content response (${res.status})`,
          requestIDFromResponse(res, requestID),
        );
      }
      // Told before the body is read, which may take minutes.
      const expiresAt = res.headers.get("X-Session-Expires-At");
      if (expiresAt && !Number.isNaN(Date.parse(expiresAt))) onSessionExpiry?.(expiresAt);
      return new Uint8Array(await readBody(() => res.arrayBuffer(), requestID));
    },
    signal,
    onRetry,
  );
}

async function apiErrorFromResponse(res: Response, fallbackRequestID: string): Promise<ApiError> {
  const body = await res.json().catch(() => null);
  const message = body?.error ?? `Request failed (${res.status})`;
  return new ApiError(
    res.status,
    message,
    requestIDFromResponse(res, fallbackRequestID),
    res.headers.get("Retry-After") ?? undefined,
    body?.details,
  );
}

function withRequestID(init: RequestInit): { requestID: string; init: RequestInit } {
  const requestID = newRequestID();
  const headers = new Headers(init.headers);
  headers.set("X-Request-ID", requestID);
  return {
    requestID,
    init: { credentials: "same-origin", ...init, headers },
  };
}

function requestIDFromResponse(res: Response, fallbackRequestID: string): string {
  return res.headers.get("X-Request-ID") || fallbackRequestID;
}

function newRequestID(): string {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

// --- Metadata ---

export interface SecretMetadataResponse {
  encrypted_meta: string;
  blob_size: number;
  burn_after_read: boolean;
  expires_at: string;
  created_at: string;
  /** Whether someone other than the owner has opened a reusable secret. */
  opened: boolean;
}

/**
 * The metadata of a live secret. One that is gone, whether it was opened
 * (one-time), deleted or expired, answers 404 like one that never existed.
 */
export function getSecretMetadata(
  publicID: string,
  metadataToken: string,
): Promise<SecretMetadataResponse> {
  return request(`/api/v1/secrets/${publicID}/meta`, {
    method: "GET",
    headers: { "X-Metadata-Token": metadataToken },
  });
}

// --- Delete ---

export function deleteSecret(
  publicID: string,
  metadataToken: string,
  deletionToken: string,
): Promise<void> {
  return request(`/api/v1/secrets/${publicID}`, {
    method: "DELETE",
    headers: {
      "X-Metadata-Token": metadataToken,
      "X-Deletion-Token": deletionToken,
    },
  });
}

// --- Upload sessions ---

export interface UploadSessionPart {
  readonly part_number: number;
  readonly offset: number;
  readonly size: number;
  readonly sha256: string;
  readonly etag?: string;
}

export interface StartUploadSessionParams {
  readonly public_id: string;
  readonly metadata_token: string;
  readonly blob_token: string;
  readonly deletion_token: string;
  readonly encrypted_meta: string;
  readonly expiration: string;
  readonly burn_after_read: boolean;
  readonly blob_size: number;
}

export interface StartUploadSessionResponse {
  readonly session_id: string;
  readonly upload_token: string;
  readonly public_id: string;
  readonly part_size: number;
  readonly blob_size: number;
  readonly expires_at: string;
  readonly upload_expires_at: string;
  readonly state: "pending" | "completed" | "aborted";
}

export interface CompleteUploadSessionResponse {
  readonly expires_at: string;
}

export function startUploadSession(
  params: StartUploadSessionParams,
  signal?: AbortSignal,
): Promise<StartUploadSessionResponse> {
  return request("/api/v1/secrets/uploads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
    signal,
  });
}

export function completeUploadSession(
  sessionID: string,
  uploadToken: string,
  signal?: AbortSignal,
): Promise<CompleteUploadSessionResponse> {
  return request(`/api/v1/secrets/uploads/${sessionID}/complete`, {
    method: "POST",
    headers: { Authorization: `Bearer ${uploadToken}` },
    signal,
  });
}

export function abortUploadSession(sessionID: string, uploadToken: string): Promise<void> {
  return request(`/api/v1/secrets/uploads/${sessionID}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${uploadToken}` },
  });
}

export function uploadSessionPart(
  sessionID: string,
  uploadToken: string,
  partNumber: number,
  offset: number,
  bytes: Blob,
  sha256: string,
  signal?: AbortSignal,
  onUploadProgress?: (sentBytes: number) => void,
): Promise<UploadSessionPart> {
  return sendWithProgress(`/api/v1/secrets/uploads/${sessionID}/parts/${partNumber}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${uploadToken}`,
      "Content-Type": "application/octet-stream",
      "X-Part-Offset": String(offset),
      "X-Part-Size": String(bytes.size),
      "X-Part-SHA256": sha256,
    },
    body: bytes,
    signal,
    onUploadProgress,
  });
}

/**
 * request() over XMLHttpRequest, for bodies whose sending should be visible:
 * fetch reports nothing until the response arrives (streamed request bodies
 * would, but only Chromium has them). Fails the way request() does: ApiError
 * for a bad status or a lost connection, AbortError when cancelled.
 */
function sendWithProgress<T>(
  url: string,
  options: {
    method: string;
    headers: Record<string, string>;
    body: Blob;
    signal?: AbortSignal;
    onUploadProgress?: (sentBytes: number) => void;
  },
): Promise<T> {
  const { requestID, init } = withRequestID({ headers: options.headers });
  const { signal, onUploadProgress } = options;
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    const settle = () => signal?.removeEventListener("abort", onAbort);
    const networkError = () =>
      new ApiError(0, "Network error — please check your connection", requestID);

    xhr.open(options.method, url);
    new Headers(init.headers).forEach((value, name) => {
      xhr.setRequestHeader(name, value);
    });
    if (onUploadProgress) {
      xhr.upload.onprogress = (event) => onUploadProgress(event.loaded);
    }
    xhr.onerror = () => {
      settle();
      reject(networkError());
    };
    xhr.onabort = () => {
      settle();
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    xhr.onload = () => {
      settle();
      const responseHeaders = new Headers();
      for (const name of ["Content-Type", "Retry-After", "X-Request-ID"]) {
        const value = xhr.getResponseHeader(name);
        if (value !== null) responseHeaders.set(name, value);
      }
      if (xhr.status === 0) {
        reject(networkError());
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        const res = new Response(xhr.responseText, {
          status: xhr.status,
          headers: responseHeaders,
        });
        apiErrorFromResponse(res, requestID).then(reject, reject);
        return;
      }
      if (xhr.status === 204) {
        resolve(undefined as T);
        return;
      }
      try {
        resolve(JSON.parse(xhr.responseText) as T);
      } catch {
        reject(networkError());
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    xhr.send(options.body);
  });
}

// --- Build version ---

/** The commit the running server was built from, or "dev" for local builds. */
export async function getVersion(): Promise<string> {
  const { version } = await request<{ version: string }>("/api/v1/version", { method: "GET" });
  return version;
}

// --- Short-code transfers ---
//
// A transfer runs in three legs: the sender creates it with its PAKE share
// and its ML-KEM encapsulation key (the offer), the receiver claims it and
// posts its answer, and the sender posts the delivery. Each leg is written
// once with POST; the other side waits for it with a GET long-poll that
// answers 204 when its window passed.

/**
 * The version of the hand-over this app speaks (FORMAT.md section 11): CPace
 * together with an ML-KEM-768 encapsulation. The app tells the relay so when
 * it opens a transfer and when it claims one. A request the relay refuses
 * over the version takes nothing: that is a 400 whose details name the side
 * that is behind, "client_too_old" for this page or "peer_too_old" for the
 * sender's device. The relay of today carries one version and never sends
 * the second; one that carries two while the hand-over moves to the next
 * does.
 */
export const TRANSFER_VERSION = 2;

export type TransferCloseReasonName = "cancelled" | "mismatch";

export interface OpenTransferResponse {
  readonly nameplate: number;
  readonly sender_token: string;
  readonly expires_at: string;
}

export interface ClaimTransferResponse {
  readonly transfer_id: string;
  readonly receiver_token: string;
  /** The transfer's version as the relay states it; a relay that states none sends no ek either. */
  readonly version?: number;
  /** The sender's PAKE share, unpadded base64url. */
  readonly offer: string;
  /** The sender's ML-KEM-768 encapsulation key, unpadded base64url, if the relay sent one. */
  readonly ek?: string;
  readonly expires_at: string;
}

/**
 * The receiver's PAKE share, ML-KEM-768 ciphertext and confirmation tag,
 * unpadded base64url.
 */
export interface TransferAnswerBody {
  readonly share: string;
  readonly ct: string;
  readonly confirmation: string;
}

/** The answer as a relay hands it on, which may leave the ciphertext out, as version 1 did. */
export type ReceivedTransferAnswer = Omit<TransferAnswerBody, "ct"> & { readonly ct?: string };

/**
 * Transfer requests skip the HTTP cache. Both sides use the same leg URLs,
 * and when both run in one browser, its cache makes a request wait for the
 * other tab's pending request on that URL: up to 20 s per step.
 */
function transferRequest<T>(url: string, init: RequestInit): Promise<T> {
  return request(url, { ...init, cache: "no-store" });
}

function bearer(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/**
 * Creates a transfer under the id the sender picked, with its offer: its
 * PAKE share and its encapsulation key.
 */
export function openTransfer(
  transferID: string,
  offer: string,
  encapsulationKey: string,
): Promise<OpenTransferResponse> {
  return transferRequest("/api/v1/transfers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      transfer_id: transferID,
      offer,
      version: TRANSFER_VERSION,
      ek: encapsulationKey,
    }),
  });
}

export function claimTransfer(nameplate: number): Promise<ClaimTransferResponse> {
  return transferRequest("/api/v1/transfers/claim", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nameplate, version: TRANSFER_VERSION }),
  });
}

export function postTransferAnswer(
  transferID: string,
  token: string,
  answer: TransferAnswerBody,
  signal?: AbortSignal,
): Promise<void> {
  return transferRequest(`/api/v1/transfers/${transferID}/answer`, {
    method: "POST",
    headers: { ...bearer(token), "Content-Type": "application/json" },
    body: JSON.stringify(answer),
    signal,
  });
}

/** One long-poll for the answer, or null when the window passed without it. */
export async function awaitTransferAnswer(
  transferID: string,
  token: string,
  signal?: AbortSignal,
): Promise<ReceivedTransferAnswer | null> {
  const body = await transferRequest<ReceivedTransferAnswer | undefined>(
    `/api/v1/transfers/${transferID}/answer`,
    { method: "GET", headers: bearer(token), signal },
  );
  return body ?? null;
}

export function postTransferDelivery(
  transferID: string,
  token: string,
  sealed: string,
  signal?: AbortSignal,
): Promise<void> {
  return transferRequest(`/api/v1/transfers/${transferID}/delivery`, {
    method: "POST",
    headers: { ...bearer(token), "Content-Type": "application/json" },
    body: JSON.stringify({ sealed }),
    signal,
  });
}

/** One long-poll for the sealed link, or null when the window passed without it. */
export async function awaitTransferDelivery(
  transferID: string,
  token: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const body = await transferRequest<{ sealed: string } | undefined>(
    `/api/v1/transfers/${transferID}/delivery`,
    { method: "GET", headers: bearer(token), signal },
  );
  return body?.sealed ?? null;
}

/** Ends a transfer early. keepalive lets the request finish while the page unloads. */
export function closeTransfer(
  transferID: string,
  token: string,
  reason: TransferCloseReasonName,
  keepalive = false,
): Promise<void> {
  return transferRequest(`/api/v1/transfers/${transferID}?reason=${reason}`, {
    method: "DELETE",
    headers: bearer(token),
    keepalive,
  });
}
