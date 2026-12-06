import { CodeMismatchError, receiveLink, sendLink, TransferEndedError } from "@secretli/format";
import { ApiError } from "../api";
import {
  CodeFormatError,
  describeReceiveError,
  describeSendError,
  httpReceiverRelay,
  httpSenderRelay,
  receiveWithCode,
  startSending,
} from "../transferSession";

// The protocol runs are stubbed; these tests are about the relay around them.
vi.mock("@secretli/format", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@secretli/format")>()),
  sendLink: vi.fn(),
  receiveLink: vi.fn(),
}));

// 32 bytes as canonical base64url: the last character carries no stray bits.
const TRANSFER_ID = `${"t".repeat(42)}A`;
const TOKEN = "k".repeat(43);

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("HTTP relays", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps long-polling through empty windows until the answer arrives", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json(200, { share: "AQID", ct: "BwgJ", confirmation: "BAUG" }));

    const answer = await httpSenderRelay(TRANSFER_ID, TOKEN).awaitAnswer();

    expect(answer).toEqual({
      share: new Uint8Array([1, 2, 3]),
      ciphertext: new Uint8Array([7, 8, 9]),
      confirmation: new Uint8Array([4, 5, 6]),
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/v1/transfers/${TRANSFER_ID}/answer`);
  });

  it("reports why the transfer ended", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      json(410, { error: "transfer has ended", details: { reason: "mismatch" } }),
    );

    await expect(httpReceiverRelay(TRANSFER_ID, TOKEN).awaitDelivery()).rejects.toEqual(
      new TransferEndedError("mismatch"),
    );
  });

  it("treats a transfer that is already deleted as expired", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(404, { error: "transfer not found" }));

    await expect(
      httpReceiverRelay(TRANSFER_ID, TOKEN).answer({
        share: new Uint8Array([1]),
        ciphertext: new Uint8Array([3]),
        confirmation: new Uint8Array([2]),
      }),
    ).rejects.toEqual(new TransferEndedError("expired"));
  });

  it("retries a transient failure while polling", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json(503, { error: "unavailable" }))
      .mockResolvedValueOnce(json(200, { sealed: "AQ" }));

    await expect(httpReceiverRelay(TRANSFER_ID, TOKEN).awaitDelivery()).resolves.toEqual(
      new Uint8Array([1]),
    );
  });

  it("retries a transient failure while writing, which the relay takes once", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json(503, { error: "unavailable" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await httpSenderRelay(TRANSFER_ID, TOKEN).deliver(new Uint8Array([1]));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe(`/api/v1/transfers/${TRANSFER_ID}/delivery`);
  });

  it("sends the answer as unpadded base64url with the bearer token", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));

    await httpReceiverRelay(TRANSFER_ID, TOKEN).answer({
      share: new Uint8Array([251, 255]),
      ciphertext: new Uint8Array([7]),
      confirmation: new Uint8Array([1]),
    });

    const [, init] = fetchMock.mock.calls[0];
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(init?.body))).toEqual({ share: "-_8", ct: "Bw", confirmation: "AQ" });
  });

  it.each([
    // A version 1 receiver answers so.
    ["no ciphertext", { share: "AQID", confirmation: "BAUG" }],
    ["an empty ciphertext", { share: "AQID", ct: "", confirmation: "BAUG" }],
  ])("hands an answer with %s to the protocol as no bytes", async (_, body) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(200, body));

    const answer = await httpSenderRelay(TRANSFER_ID, TOKEN).awaitAnswer();

    expect(answer).toEqual({
      share: new Uint8Array([1, 2, 3]),
      ciphertext: new Uint8Array(0),
      confirmation: new Uint8Array([4, 5, 6]),
    });
  });
});

describe("receiveWithCode", () => {
  afterEach(() => vi.restoreAllMocks());

  it("rejects a malformed code without contacting the server", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");

    await expect(receiveWithCode("7-acid")).rejects.toBeInstanceOf(CodeFormatError);
    await expect(receiveWithCode("7-acid-rokcet")).rejects.toEqual(new CodeFormatError("rokcet"));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/** The relay's words for a receiver that is behind; no client goes by them. */
const TOO_OLD_IN_WORDS =
  "this version of secretli is too old to hand over links with a code: update it, then try again";

/** What the relay answers a claim or an open with, with a reason in its details. */
function refused(status: number, reason: unknown): ApiError {
  const message = `a ${status} with the reason ${JSON.stringify(reason)}`;
  return new ApiError(status, message, undefined, undefined, { reason });
}

describe("error messages", () => {
  it.each([
    [new CodeMismatchError(), "The code didn't match. Start again for a new code."],
    [
      new TransferEndedError("expired"),
      "Nobody entered the code in time. Start again for a new code.",
    ],
    [
      new TransferEndedError("cancelled"),
      "The other device stopped the transfer. Start again for a new code.",
    ],
    [new ApiError(503, "busy"), "Too many transfers right now. Try again in a minute."],
    [new Error("boom"), "The transfer failed. Start again for a new code."],
    [
      refused(400, "client_too_old"),
      "This page is out of date and can't send with a code. Copy the link instead: reloading would lose it.",
    ],
    // While a transfer is opened there is no other device that could be behind.
    [refused(400, "peer_too_old"), "The transfer failed. Start again for a new code."],
    [refused(403, "client_too_old"), "The transfer failed. Start again for a new code."],
    [new ApiError(400, TOO_OLD_IN_WORDS), "The transfer failed. Start again for a new code."],
  ])("tells the sender about %s", (err, message) => {
    expect(describeSendError(err)).toBe(message);
  });

  it.each([
    [new CodeFormatError(), "Codes look like 7-acid-rocket: a number and two words."],
    [new CodeFormatError("rokcet"), '"rokcet" isn\'t a code word. Check the spelling.'],
    [
      new ApiError(404, "missing"),
      "No transfer with that number. Check the code, or ask for a new one.",
    ],
    [new ApiError(409, "claimed"), "That code was already used. Ask for a new one."],
    [new CodeMismatchError(), "The code didn't match. Ask for a new code."],
    [new TransferEndedError("cancelled"), "The sender stopped the transfer."],
    [new TransferEndedError("expired"), "The code expired. Ask for a new one."],
    [new ApiError(429, "slow down"), "Too many attempts. Wait a minute and try again."],
    [refused(400, "client_too_old"), "This page is out of date. Reload it and try again."],
    [
      refused(400, "peer_too_old"),
      "The sender's Secretli is out of date. Once they have updated it, or reloaded the page in their browser, ask for a new code.",
    ],
    // Who is behind is read from the reason under a 400 and from nothing else.
    [refused(403, "client_too_old"), "The transfer failed. Ask for a new code."],
    [refused(500, "peer_too_old"), "The transfer failed. Ask for a new code."],
    [refused(400, "server_too_old"), "The transfer failed. Ask for a new code."],
    [refused(400, ["client_too_old"]), "The transfer failed. Ask for a new code."],
    [new ApiError(400, TOO_OLD_IN_WORDS), "The transfer failed. Ask for a new code."],
    [new ApiError(400, "bad request"), "The transfer failed. Ask for a new code."],
  ])("tells the receiver about %s", (err, message) => {
    expect(describeReceiveError(err)).toBe(message);
  });
});

describe("closing a transfer", () => {
  const LINK = "https://secretli.example/s#key";

  /** A fake relay that opens and claims transfers and records every close. */
  function fakeRelay() {
    const closes: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === "DELETE") {
        closes.push(
          `${new URL(url, "http://x").searchParams.get("reason")}${init.keepalive ? " (keepalive)" : ""}`,
        );
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/claim")) {
        return json(200, {
          transfer_id: TRANSFER_ID,
          receiver_token: TOKEN,
          offer: "AQID",
          expires_at: "2026-10-05T10:00:00Z",
        });
      }
      return json(201, {
        nameplate: 3,
        sender_token: TOKEN,
        expires_at: "2026-10-05T10:00:00Z",
      });
    });
    return closes;
  }

  afterEach(() => vi.restoreAllMocks());

  it("does not cancel a transfer the sender already handed over", async () => {
    const closes = fakeRelay();
    vi.mocked(sendLink).mockResolvedValue();

    const transfer = await startSending(LINK);
    await transfer.done;
    transfer.cancel();

    expect(closes).toEqual([]);
  });

  it("does not cancel after a mismatch, which the protocol closed itself", async () => {
    const closes = fakeRelay();
    vi.mocked(sendLink).mockRejectedValue(new CodeMismatchError());

    const transfer = await startSending(LINK);
    await expect(transfer.done).rejects.toBeInstanceOf(CodeMismatchError);
    transfer.cancel();

    expect(closes).toEqual([]);
  });

  it("cancels a transfer still waiting for the other side, also while the page unloads", async () => {
    const closes = fakeRelay();
    vi.mocked(sendLink).mockReturnValue(new Promise(() => {}));

    const transfer = await startSending(LINK);
    transfer.cancel();
    transfer.cancel();

    expect(closes).toEqual(["cancelled (keepalive)"]);
  });

  it("does not cancel after the receiver got the link", async () => {
    const closes = fakeRelay();
    vi.mocked(receiveLink).mockResolvedValue(LINK);
    const controller = new AbortController();

    await expect(receiveWithCode("7-acid-rocket", controller.signal)).resolves.toBe(LINK);
    controller.abort();

    expect(closes).toEqual([]);
  });

  it("cancels when the receiver gives up while waiting", async () => {
    const closes = fakeRelay();
    let started = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.mocked(receiveLink).mockImplementation(() => {
      started();
      return new Promise(() => {});
    });
    const controller = new AbortController();

    void receiveWithCode("7-acid-rocket", controller.signal);
    await running;
    controller.abort();

    expect(closes).toEqual(["cancelled (keepalive)"]);
  });

  it("releases the sender when receiving fails unexpectedly", async () => {
    const closes = fakeRelay();
    vi.mocked(receiveLink).mockRejectedValue(new Error("network"));

    await expect(receiveWithCode("7-acid-rocket")).rejects.toThrow("network");

    expect(closes).toEqual(["cancelled (keepalive)"]);
  });

  it("does not cancel a transfer the sender already ended", async () => {
    const closes = fakeRelay();
    vi.mocked(receiveLink).mockRejectedValue(new CodeMismatchError());

    await expect(receiveWithCode("7-acid-rocket")).rejects.toBeInstanceOf(CodeMismatchError);

    expect(closes).toEqual([]);
  });
});
