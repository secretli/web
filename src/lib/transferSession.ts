/**
 * Runs short-code transfers over the HTTP relay. Pages load this module only
 * when someone sends or receives with a code, which keeps the CPace and
 * ML-KEM code and the word list out of the initial bundle.
 *
 * The hand-over is version 2 of FORMAT.md section 11 and nothing older: what
 * the relay hands on without its version 2 parts is never run as version 1.
 */

import {
  base64UrlDecode,
  base64UrlEncode,
  CodeMismatchError,
  createOffer,
  formatCode,
  parseCode,
  type ReceiverRelay,
  randomWords,
  receiveLink,
  type SenderRelay,
  sendLink,
  TransferEndedError,
  type TransferParty,
} from "@secretli/format";
import {
  ApiError,
  awaitTransferAnswer,
  awaitTransferDelivery,
  claimTransfer,
  closeTransfer,
  isTransientStatus,
  MAX_TRANSIENT_ATTEMPTS,
  openTransfer,
  postTransferAnswer,
  postTransferDelivery,
  retryDelayMs,
  TRANSFER_VERSION,
} from "./api";

/** The typed code could not be read; nothing was sent to the server. */
export class CodeFormatError extends Error {
  readonly word?: string;

  constructor(word?: string) {
    super(word ? `unknown code word: ${word}` : "malformed code");
    this.name = "CodeFormatError";
    this.word = word;
  }
}

/** The session id is the transfer id, so it is as random as a share secret. */
const SESSION_ID_BYTES = 32;

/**
 * How long a sender waits for the receiver, by its own clock from just
 * before it opens the transfer: a transfer's ten minutes. The relay says
 * when a transfer expires, but a relay that does not keep to it, or whoever
 * answers in its place, could keep the sender waiting longer; with a break
 * of the curve, every minute of that is time to search the codes (FORMAT.md
 * section 11.4). So the sender stops at its own deadline, whatever the
 * relay says.
 */
export const SENDER_WAIT_MS = 10 * 60_000;

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });
}

function endedError(err: unknown): TransferEndedError | null {
  if (!(err instanceof ApiError)) return null;
  if (err.status === 410) return new TransferEndedError(String(err.details?.reason ?? "expired"));
  // Cleanup deletes a transfer shortly after it ends.
  if (err.status === 404) return new TransferEndedError("expired");
  return null;
}

/**
 * Runs a relay request until it yields a value: a long-poll answers null
 * when its window passed, and a transient failure is retried. Writes are
 * idempotent on the relay, so retrying them is safe too.
 */
async function untilDone<T>(attempt: () => Promise<T | null>, signal?: AbortSignal): Promise<T> {
  let failures = 0;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const value = await attempt();
      failures = 0;
      if (value !== null) return value;
    } catch (err) {
      const ended = endedError(err);
      if (ended) throw ended;
      const transient = err instanceof ApiError && isTransientStatus(err.status);
      if (!transient || ++failures >= MAX_TRANSIENT_ATTEMPTS) throw err;
      await delay(retryDelayMs(failures, err.retryAfter), signal);
    }
  }
}

/** Writes once, retrying transient failures. */
async function write(post: () => Promise<void>, signal?: AbortSignal): Promise<void> {
  await untilDone(async () => {
    await post();
    return true;
  }, signal);
}

/** The sender's view of the relay, over HTTP long-polling. */
export function httpSenderRelay(
  transferID: string,
  token: string,
  signal?: AbortSignal,
): SenderRelay {
  return {
    async awaitAnswer() {
      const answer = await untilDone(() => awaitTransferAnswer(transferID, token, signal), signal);
      return {
        share: base64UrlDecode(answer.share),
        // An answer without a ciphertext, as version 1 had it, reaches the
        // library as no bytes, which the library ends as a mismatch.
        ciphertext: answer.ct ? base64UrlDecode(answer.ct) : new Uint8Array(0),
        confirmation: base64UrlDecode(answer.confirmation),
      };
    },
    deliver: (sealed) =>
      write(() => postTransferDelivery(transferID, token, base64UrlEncode(sealed), signal), signal),
    close: (reason) => closeTransfer(transferID, token, reason),
  };
}

/** The receiver's view of the relay, over HTTP long-polling. */
export function httpReceiverRelay(
  transferID: string,
  token: string,
  signal?: AbortSignal,
): ReceiverRelay {
  return {
    answer: (answer) =>
      write(
        () =>
          postTransferAnswer(
            transferID,
            token,
            {
              share: base64UrlEncode(answer.share),
              ct: base64UrlEncode(answer.ciphertext),
              confirmation: base64UrlEncode(answer.confirmation),
            },
            signal,
          ),
        signal,
      ),
    async awaitDelivery() {
      const sealed = await untilDone(
        () => awaitTransferDelivery(transferID, token, signal),
        signal,
      );
      return base64UrlDecode(sealed);
    },
    close: (reason) => closeTransfer(transferID, token, reason),
  };
}

export interface SendingTransfer {
  /** The code to show, like "7-acid-rocket". */
  readonly code: string;
  readonly expiresAt: number;
  /** Settles when the link was handed over, or with the reason it was not. */
  readonly done: Promise<void>;
  /** Stops waiting and ends the transfer, also while the page unloads. */
  cancel(): void;
}

/**
 * Whether the transfer is over on the relay already: delivered (which ends
 * it), closed as a mismatch by the protocol, or ended by the other side.
 * Closing it again would only send a misleading "cancelled".
 */
function transferEnded(err?: unknown): boolean {
  return err === undefined || err instanceof CodeMismatchError || err instanceof TransferEndedError;
}

export async function startSending(
  link: string,
  senderWaitMs = SENDER_WAIT_MS,
): Promise<SendingTransfer> {
  const sid = crypto.getRandomValues(new Uint8Array(SESSION_ID_BYTES));
  const transferID = base64UrlEncode(sid);
  const party: TransferParty = { words: randomWords(), sid, origin: window.location.origin };
  // The offer depends on the session id, so the sender picks the id and
  // creates the transfer with its offer in one request.
  const offer = createOffer(party);
  const deadline = Date.now() + senderWaitMs;
  const opened = await openTransfer(
    transferID,
    base64UrlEncode(offer.share),
    base64UrlEncode(offer.encapsulationKey),
  );

  const controller = new AbortController();
  const relay = httpSenderRelay(transferID, opened.sender_token, controller.signal);
  let ended = false;
  // At the sender's own deadline the wait stops, and the transfer ends as an
  // expired one, closed so that a receiver stops waiting too.
  let pastDeadline = false;
  const timer = setTimeout(
    () => {
      pastDeadline = true;
      controller.abort();
    },
    Math.max(0, deadline - Date.now()),
  );
  const done = sendLink(relay, party, offer, link).then(
    () => clearTimeout(timer),
    (err: unknown) => {
      clearTimeout(timer);
      if (!pastDeadline) throw err;
      closeTransfer(transferID, opened.sender_token, "cancelled", true).catch(() => {});
      throw new TransferEndedError("expired");
    },
  );
  done.then(
    () => {
      ended = true;
    },
    (err) => {
      // A cancelled wait rejects too; whoever awaits done handles the rest.
      ended = transferEnded(err);
    },
  );

  return {
    code: formatCode(opened.nameplate, party.words),
    expiresAt: Math.min(Date.parse(opened.expires_at), deadline),
    done,
    cancel() {
      if (ended || controller.signal.aborted) return;
      clearTimeout(timer);
      controller.abort();
      closeTransfer(transferID, opened.sender_token, "cancelled", true).catch(() => {});
    },
  };
}

/** Claims the transfer behind a typed code and returns the link it carries. */
export async function receiveWithCode(input: string, signal?: AbortSignal): Promise<string> {
  const parsed = parseCode(input);
  if (!parsed.ok)
    throw new CodeFormatError(parsed.error === "unknown-word" ? parsed.word : undefined);

  const claimed = await claimTransfer(parsed.nameplate);
  const cancel = () => {
    closeTransfer(claimed.transfer_id, claimed.receiver_token, "cancelled", true).catch(() => {});
  };
  // Tell the sender right away if the receiver gives up while waiting.
  signal?.addEventListener("abort", cancel, { once: true });
  const relay = httpReceiverRelay(claimed.transfer_id, claimed.receiver_token, signal);
  try {
    // An offer without an encapsulation key, as version 1 had it, goes to
    // the library as no bytes, and the library ends it as a mismatch without
    // answering. An offer that has a key, but that the relay does not name
    // as version 2, is not run at all: the catch below releases the sender.
    const encapsulationKey = claimed.ek ? base64UrlDecode(claimed.ek) : new Uint8Array(0);
    if (encapsulationKey.length !== 0 && claimed.version !== TRANSFER_VERSION) {
      throw new Error("the relay handed out a transfer that is not version 2");
    }
    return await receiveLink(
      relay,
      {
        words: parsed.words,
        sid: base64UrlDecode(claimed.transfer_id),
        origin: window.location.origin,
      },
      base64UrlDecode(claimed.offer),
      encapsulationKey,
    );
  } catch (err) {
    // Any other failure leaves the transfer claimed; release the sender now
    // instead of letting it wait for the expiry.
    if (!transferEnded(err) && !signal?.aborted) cancel();
    throw err;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

function rateLimited(err: unknown): boolean {
  return err instanceof ApiError && err.status === 429;
}

/**
 * Which side is behind, when the relay refused a transfer for its version:
 * "client_too_old" is this page, "peer_too_old" the sender's device. Only
 * the reason in the details of a 400 says so; the relay's words are not
 * looked at.
 */
function refusalReason(err: unknown): unknown {
  return err instanceof ApiError && err.status === 400 ? err.details?.reason : undefined;
}

/** What the sender sees when a transfer fails. */
export function describeSendError(err: unknown): string {
  if (err instanceof CodeMismatchError) return "The code didn't match. Start again for a new code.";
  if (err instanceof TransferEndedError && err.reason === "expired") {
    return "Nobody entered the code in time. Start again for a new code.";
  }
  if (err instanceof TransferEndedError && err.reason === "cancelled") {
    return "The other device stopped the transfer. Start again for a new code.";
  }
  if (err instanceof ApiError && err.status === 503) {
    return "Too many transfers right now. Try again in a minute.";
  }
  if (rateLimited(err)) return "Too many attempts. Wait a minute and try again.";
  // A reload is the way to a newer page, but the link exists on this page
  // alone and would be gone with it. Only this page can be behind while a
  // transfer is opened, so the sender reads no other reason.
  if (refusalReason(err) === "client_too_old") {
    return "This page is out of date and can't send with a code. Copy the link instead: reloading would lose it.";
  }
  return "The transfer failed. Start again for a new code.";
}

/** What the receiver sees when a code doesn't work. */
export function describeReceiveError(err: unknown): string {
  if (err instanceof CodeFormatError) {
    return err.word
      ? `"${err.word}" isn't a code word. Check the spelling.`
      : "Codes look like 7-acid-rocket: a number and two words.";
  }
  if (err instanceof ApiError && err.status === 404) {
    return "No transfer with that number. Check the code, or ask for a new one.";
  }
  if (err instanceof ApiError && err.status === 409)
    return "That code was already used. Ask for a new one.";
  // The relay refused the claim without spending it: after a reload the
  // same code works, within its ten minutes.
  if (refusalReason(err) === "client_too_old") {
    return "This page is out of date. Reload it and try again.";
  }
  // The sender's transfer is of an older version, so its code is of no use
  // to this page. Only a relay that carries two versions says so.
  if (refusalReason(err) === "peer_too_old") {
    return "The sender's Secretli is out of date. Once they have updated it, or reloaded the page in their browser, ask for a new code.";
  }
  if (err instanceof CodeMismatchError) return "The code didn't match. Ask for a new code.";
  if (err instanceof TransferEndedError) {
    return err.reason === "cancelled"
      ? "The sender stopped the transfer."
      : "The code expired. Ask for a new one.";
  }
  if (rateLimited(err)) return "Too many attempts. Wait a minute and try again.";
  return "The transfer failed. Ask for a new code.";
}
