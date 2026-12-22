import { ApiError, type RetrievalSessionResponse } from "../api";
import { BlobTokenRejectedError, RetrievalSession } from "../retrievalSession";

const api = vi.hoisted(() => ({ startRetrievalSession: vi.fn() }));
vi.mock("../api", async (importOriginal) => {
  const original = await importOriginal<typeof import("../api")>();
  return { ...original, ...api };
});

const LOST = new ApiError(0, "Network error — please check your connection");
const RIGHT = "right-blob-token";
const WRONG = "wrong-blob-token";

/**
 * A one-time secret on a server that lets a client repeat an opening. The
 * first `lost` answers never arrive, though the server acted on the requests.
 */
function installOneTimeSecret({ lost = 0, knowsHeader = true } = {}) {
  const sessions = new Set<string>();
  let opened = false;
  api.startRetrievalSession.mockImplementation(
    async (_id: string, blobToken: string, chosen: string): Promise<RetrievalSessionResponse> => {
      const answer = (): RetrievalSessionResponse => {
        const repeated = knowsHeader && sessions.has(chosen);
        if (!repeated) {
          if (opened) throw new ApiError(404, "secret not found");
          if (blobToken !== RIGHT) {
            throw new ApiError(403, "invalid blob token", undefined, undefined, {
              attempts_left: 9,
            });
          }
          opened = true;
          sessions.add(chosen);
        }
        return {
          session_token: knowsHeader ? chosen : "chosen-by-the-server",
          blob_size: 4096,
          expires_at: "2026-12-22T12:15:00Z",
          burn_after_read: true,
        };
      };
      if (lost-- > 0) {
        try {
          answer();
        } catch {
          // Lost as well.
        }
        throw LOST;
      }
      return answer();
    },
  );
}

/** The session tokens the page asked with, request by request. */
const askedWith = () => api.startRetrievalSession.mock.calls.map((call) => call[2]);

describe("RetrievalSession", () => {
  beforeEach(() => {
    api.startRetrievalSession.mockReset();
  });

  it("asks for a session of its own choosing, and uses the token in the answer", async () => {
    installOneTimeSecret({ knowsHeader: false });
    const session = new RetrievalSession("pub-id", "deletion-token");

    expect((await session.open(RIGHT)).session_token).toBe("chosen-by-the-server");

    expect(api.startRetrievalSession).toHaveBeenCalledWith(
      "pub-id",
      RIGHT,
      expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      "deletion-token",
      undefined,
    );
  });

  it("starts one session, however often it is opened", async () => {
    installOneTimeSecret();
    const session = new RetrievalSession("pub-id");

    const first = await session.open(RIGHT);
    expect(await session.open(RIGHT)).toBe(first);
    await expect(session.open(WRONG)).rejects.toBeInstanceOf(BlobTokenRejectedError);
    expect(api.startRetrievalSession).toHaveBeenCalledTimes(1);
  });

  it("gets the session of an opening whose answer was lost", async () => {
    installOneTimeSecret({ lost: 1 });
    const session = new RetrievalSession("pub-id");

    await expect(session.open(RIGHT)).rejects.toBe(LOST);
    const opened = await session.open(RIGHT);

    const [first, again] = askedWith();
    expect(again).toBe(first);
    expect(opened.session_token).toBe(first);
  });

  it("finds the secret gone after a lost answer on a server that can't repeat it", async () => {
    installOneTimeSecret({ lost: 1, knowsHeader: false });
    const session = new RetrievalSession("pub-id");

    await expect(session.open(RIGHT)).rejects.toBe(LOST);
    await expect(session.open(RIGHT)).rejects.toMatchObject({ status: 404 });
  });

  it("takes a mistyped password after a lost answer for what it is", async () => {
    installOneTimeSecret({ lost: 1 });
    const session = new RetrievalSession("pub-id");

    // The right password used the secret up, but nobody knows yet. With the
    // same session token the typo would get its session.
    await expect(session.open(RIGHT)).rejects.toBe(LOST);
    await expect(session.open(WRONG)).rejects.toBeInstanceOf(BlobTokenRejectedError);

    expect(new Set(askedWith()).size).toBe(2);
    expect((await session.open(RIGHT)).burn_after_read).toBe(true);
    expect(api.startRetrievalSession).toHaveBeenCalledTimes(3);
  });

  it("doesn't call a secret gone while an earlier opening has no answer", async () => {
    installOneTimeSecret({ lost: 1 });
    const session = new RetrievalSession("pub-id");
    await expect(session.open(RIGHT)).rejects.toBe(LOST);

    const answer = api.startRetrievalSession.getMockImplementation();
    let calls = 0;
    api.startRetrievalSession.mockImplementation(async (...args) => {
      // The typo is answered, asking again for the first opening is not.
      if (++calls === 2) throw LOST;
      return answer?.(...args);
    });
    await expect(session.open(WRONG)).rejects.toBe(LOST);
    expect((await session.open(RIGHT)).burn_after_read).toBe(true);
  });

  it("says how many tries are left, and asks with a new token after a definite no", async () => {
    installOneTimeSecret();
    const session = new RetrievalSession("pub-id");

    await expect(session.open(WRONG)).rejects.toMatchObject({ attemptsLeft: 9 });
    await expect(session.open(WRONG)).rejects.toMatchObject({ attemptsLeft: 9 });
    const [first, second] = askedWith();
    expect(second).not.toBe(first);
  });

  it("chooses another token when the first one's session has ended", async () => {
    installOneTimeSecret();
    api.startRetrievalSession.mockRejectedValueOnce(LOST);
    api.startRetrievalSession.mockRejectedValueOnce(
      new ApiError(409, "session token already used; choose another"),
    );
    const session = new RetrievalSession("pub-id");

    await expect(session.open(RIGHT)).rejects.toBe(LOST);
    expect((await session.open(RIGHT)).burn_after_read).toBe(true);

    const [lost, taken, fresh] = askedWith();
    expect(taken).toBe(lost);
    expect(fresh).not.toBe(taken);
  });

  it("starts anew once the session ended", async () => {
    api.startRetrievalSession.mockImplementation(async (_id, _blob, chosen) => ({
      session_token: chosen,
    }));
    const session = new RetrievalSession("pub-id");

    const first = await session.open(RIGHT);
    session.end();
    const second = await session.open(RIGHT);
    expect(second.session_token).not.toBe(first.session_token);
  });
});
