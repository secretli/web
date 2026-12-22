import { base64UrlEncode } from "@secretli/format";
import {
  ApiError,
  isTransientStatus,
  type RetrievalSessionResponse,
  startRetrievalSession,
} from "./api";

/** The server did not accept the blob token: the link or password is wrong. */
export class BlobTokenRejectedError extends Error {
  /**
   * How many more wrong ones the secret takes, when the server said so; at
   * 0 the server has deleted it.
   */
  readonly attemptsLeft?: number;

  constructor(attemptsLeft?: number) {
    super("The blob token was rejected");
    this.attemptsLeft = attemptsLeft;
  }
}

/** A retrieval session's token: 32 random bytes. */
const SESSION_TOKEN_BYTES = 32;

function newSessionToken(): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(SESSION_TOKEN_BYTES)));
}

/**
 * The retrieval session of one secret. Starting it is what uses up a one-time
 * secret, so a started session is kept and reused until the server stops
 * accepting it, and an answer that got lost must not cost the only opening:
 * the page chooses the session's token itself, and asking again with the same
 * token gets the same session. A server that doesn't know the header chooses
 * its own, so the token that counts is always the one in the answer.
 */
export class RetrievalSession {
  private readonly publicID: string;
  private readonly deletionToken?: string;
  private kept: { blobToken: string; session: RetrievalSessionResponse } | null = null;
  /**
   * The session tokens of openings without a definite answer, by the blob
   * token they were sent with. One each: whoever repeats a session token gets
   * its session, and the blob token is not looked at again, so with a retyped
   * password it would seem to fit.
   */
  private readonly unanswered = new Map<string, string>();

  constructor(publicID: string, deletionToken?: string) {
    this.publicID = publicID;
    this.deletionToken = deletionToken;
  }

  /** The session for this blob token: the one already started, or a new one. */
  async open(blobToken: string, signal?: AbortSignal): Promise<RetrievalSessionResponse> {
    if (this.kept) {
      if (this.kept.blobToken === blobToken) return this.kept.session;
      // The server already accepted a token for this secret, and a secret has
      // exactly one: any other token comes from a mistyped password. Asking the
      // server would only get a 404 once a one-time secret is used up.
      throw new BlobTokenRejectedError();
    }
    try {
      return await this.start(blobToken, signal);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      // The session this token stood for has ended, and its token stays taken.
      if (err.status === 409) return this.start(blobToken, signal);
      if (err.status === 403) {
        const left = err.details?.attempts_left;
        throw new BlobTokenRejectedError(typeof left === "number" ? left : undefined);
      }
      // Gone, or used up by an opening whose answer never arrived. If that one
      // did go through, its password was right and this one is a typo.
      if (err.status === 404 && (await this.openedUnanswered(signal))) {
        throw new BlobTokenRejectedError();
      }
      throw err;
    }
  }

  /** Lets go of a session the server no longer accepts. */
  end() {
    this.kept = null;
  }

  private async start(blobToken: string, signal?: AbortSignal): Promise<RetrievalSessionResponse> {
    const sessionToken = this.unanswered.get(blobToken) ?? newSessionToken();
    this.unanswered.set(blobToken, sessionToken);
    try {
      const session = await startRetrievalSession(
        this.publicID,
        blobToken,
        sessionToken,
        this.deletionToken,
        signal,
      );
      this.unanswered.clear();
      this.kept = { blobToken, session };
      return session;
    } catch (err) {
      if (err instanceof ApiError && !isTransientStatus(err.status)) {
        this.unanswered.delete(blobToken);
      }
      throw err;
    }
  }

  /**
   * Asks again for the openings that got no answer, and says whether one had
   * gone through; its session is kept then. The secret takes no more tokens,
   * so this counts as no try.
   */
  private async openedUnanswered(signal?: AbortSignal): Promise<boolean> {
    for (const blobToken of [...this.unanswered.keys()]) {
      try {
        await this.start(blobToken, signal);
        return true;
      } catch (err) {
        // Without an answer again it stays open whether the secret is gone.
        if (!(err instanceof ApiError) || isTransientStatus(err.status)) throw err;
      }
    }
    return false;
  }
}
