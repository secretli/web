import {
  base64UrlDecode,
  base64UrlEncode,
  CodeMismatchError,
  ENCAPSULATION_KEY_BYTES,
  KEM_CIPHERTEXT_BYTES,
  TransferEndedError,
} from "@secretli/format";
import { ApiError } from "../api";
import {
  describeReceiveError,
  describeSendError,
  receiveWithCode,
  startSending,
} from "../transferSession";

// The hand-over is version 2 or nothing (FORMAT.md section 11.3). Nothing is
// stubbed here but the network: the real sender and the real receiver run
// against a relay that can hand on something else than it was given, and the
// tests look at what goes over the wire. A transfer that is not version 2 in
// every part is never answered and never delivered.

type Body = Record<string, unknown>;

const LINK = "https://secretli.example/s#key";
const EXPIRES_AT = "2026-12-04T10:10:00Z";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

/** A value that arrives once, for the request that waits for it. */
function slot<T>() {
  let put: (value: T) => void = () => {};
  const taken = new Promise<T>((resolve) => {
    put = resolve;
  });
  return { put, taken };
}

/**
 * One transfer on a relay that lives behind fetch: it keeps the legs, lets a
 * long-poll wait for its leg or for the end of the transfer, and writes down
 * every request.
 */
function fakeRelay() {
  const answer = slot<Body>();
  const delivery = slot<Body>();
  const closed = slot<string>();

  const relay = {
    /** Every request in the order it arrived, like "claim" or "close mismatch". */
    log: [] as string[],
    /** What each side wrote, by leg. */
    wrote: {} as Record<string, Body>,
    /** Changes what the receiver gets for its claim. */
    handOut: (claimed: Body): Body => claimed,
    /** Changes the answer the sender gets. */
    handOn: (answered: Body): Body => answered,
    /** Answers the open or the claim with this refusal instead. */
    refuse: undefined as Response | undefined,
    /** When the relay says the transfer expires. */
    expiresAt: EXPIRES_AT,
    closes: () => relay.log.filter((line) => line.startsWith("close ")),
  };

  /**
   * A long-poll: the leg when it comes, or how the transfer ended. Like a
   * real fetch, it gives up when the request is aborted.
   */
  async function waitFor(
    leg: Promise<Body>,
    signal: AbortSignal | null | undefined,
    change = (body: Body) => body,
  ): Promise<Response> {
    const ended = closed.taken.then((reason) =>
      json(410, { error: "transfer has ended", details: { reason } }),
    );
    const aborted = new Promise<never>((_, reject) => {
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return Promise.race([leg.then((body) => json(200, change(body))), ended, aborted]);
  }

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input), "http://relay.example");
    const leg = url.pathname.split("/").at(-1);
    const body: Body = init?.body ? JSON.parse(String(init.body)) : {};

    if (init?.method === "DELETE") {
      const reason = String(url.searchParams.get("reason"));
      relay.log.push(`close ${reason}`);
      closed.put(reason);
      return new Response(null, { status: 204 });
    }
    if (init?.method === "POST" && leg === "transfers") {
      relay.log.push("open");
      relay.wrote.open = body;
      if (relay.refuse) return relay.refuse;
      return json(201, { nameplate: 7, sender_token: "s".repeat(43), expires_at: relay.expiresAt });
    }
    if (init?.method === "POST" && leg === "claim") {
      relay.log.push("claim");
      relay.wrote.claim = body;
      if (relay.refuse) return relay.refuse;
      const { transfer_id, version, offer, ek } = relay.wrote.open;
      return json(
        200,
        relay.handOut({
          transfer_id,
          receiver_token: "r".repeat(43),
          version,
          offer,
          ek,
          expires_at: EXPIRES_AT,
        }),
      );
    }
    if (init?.method === "POST" && leg === "answer") {
      relay.log.push("answer");
      relay.wrote.answer = body;
      answer.put(body);
      return new Response(null, { status: 204 });
    }
    if (init?.method === "POST" && leg === "delivery") {
      relay.log.push("deliver");
      relay.wrote.delivery = body;
      delivery.put(body);
      return new Response(null, { status: 204 });
    }
    if (leg === "answer") {
      relay.log.push("await answer");
      return waitFor(answer.taken, init?.signal, relay.handOn);
    }
    relay.log.push("await delivery");
    return waitFor(delivery.taken, init?.signal);
  });

  return relay;
}

function without(body: Body, ...members: string[]): Body {
  return Object.fromEntries(Object.entries(body).filter(([name]) => !members.includes(name)));
}

const bytes = (member: unknown) => base64UrlDecode(String(member));
const oneShort = (member: unknown) => base64UrlEncode(bytes(member).subarray(1));
const oneLong = (member: unknown) => base64UrlEncode(Uint8Array.of(...bytes(member), 0));

/** The first twelve bits are the key's first coefficient: 4095 is not below the modulus, 3329. */
function aboveTheModulus(key: unknown): string {
  const changed = bytes(key);
  changed[0] = 0xff;
  changed[1] |= 0x0f;
  return base64UrlEncode(changed);
}

function oneBitChanged(member: unknown): string {
  const changed = bytes(member);
  changed[0] ^= 1;
  return base64UrlEncode(changed);
}

describe("a hand-over between two pages", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is version 2 in every leg, and the link arrives", async () => {
    const relay = fakeRelay();

    const sending = await startSending(LINK);
    await expect(receiveWithCode(sending.code)).resolves.toBe(LINK);
    await sending.done;

    expect(relay.log.slice(0, 4)).toEqual(["open", "await answer", "claim", "answer"]);
    expect(relay.log.slice(4).sort()).toEqual(["await delivery", "deliver"]);

    const { open, claim, answer, delivery } = relay.wrote;
    expect(Object.keys(open).sort()).toEqual(["ek", "offer", "transfer_id", "version"]);
    expect(open.version).toBe(2);
    expect(bytes(open.transfer_id)).toHaveLength(32);
    expect(bytes(open.offer)).toHaveLength(32);
    expect(bytes(open.ek)).toHaveLength(ENCAPSULATION_KEY_BYTES);
    expect(claim).toEqual({ nameplate: 7, version: 2 });
    expect(Object.keys(answer).sort()).toEqual(["confirmation", "ct", "share"]);
    expect(bytes(answer.share)).toHaveLength(32);
    expect(bytes(answer.ct)).toHaveLength(KEM_CIPHERTEXT_BYTES);
    expect(bytes(answer.confirmation)).toHaveLength(32);
    expect(Object.keys(delivery)).toEqual(["sealed"]);
  });
});

describe("an offer that is not a version 2 offer", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each<[string, (claimed: Body) => Body]>([
    [
      "without a key or a version, as a relay from before version 2 hands it out",
      (claimed) => without(claimed, "ek", "version"),
    ],
    ["without a key, named version 1", (claimed) => ({ ...without(claimed, "ek"), version: 1 })],
    ["without a key, named version 2", (claimed) => without(claimed, "ek")],
    ["with an empty key", (claimed) => ({ ...claimed, ek: "" })],
    ["with a key one byte short", (claimed) => ({ ...claimed, ek: oneShort(claimed.ek) })],
    ["with a key one byte long", (claimed) => ({ ...claimed, ek: oneLong(claimed.ek) })],
    [
      "with a key that has a coefficient above the modulus",
      (claimed) => ({ ...claimed, ek: aboveTheModulus(claimed.ek) }),
    ],
  ])("%s is a mismatch, and gets no answer", async (_, handOut) => {
    const relay = fakeRelay();
    relay.handOut = handOut;

    const sending = await startSending(LINK);
    const failure = await receiveWithCode(sending.code).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(CodeMismatchError);
    expect(describeReceiveError(failure)).toBe("The code didn't match. Ask for a new code.");
    expect(relay.log).toEqual(["open", "await answer", "claim", "close mismatch"]);
    await expect(sending.done).rejects.toEqual(new TransferEndedError("mismatch"));
  });

  it.each<[string, (claimed: Body) => Body]>([
    ["no version", (claimed) => without(claimed, "version")],
    ["version 1", (claimed) => ({ ...claimed, version: 1 })],
    ["version 3", (claimed) => ({ ...claimed, version: 3 })],
    ["version 2 as text", (claimed) => ({ ...claimed, version: "2" })],
  ])("with a key, named %s, is not run at all", async (_, handOut) => {
    const relay = fakeRelay();
    relay.handOut = handOut;

    const sending = await startSending(LINK);
    const failure = await receiveWithCode(sending.code).catch((err: unknown) => err);

    expect(failure).not.toBeInstanceOf(CodeMismatchError);
    expect(failure).toEqual(new Error("the relay handed out a transfer that is not version 2"));
    expect(describeReceiveError(failure)).toBe("The transfer failed. Ask for a new code.");
    expect(relay.log).toEqual(["open", "await answer", "claim", "close cancelled"]);
    await expect(sending.done).rejects.toEqual(new TransferEndedError("cancelled"));
  });
});

describe("an answer that is not a version 2 answer", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each<[string, (answered: Body) => Body]>([
    [
      "without a ciphertext, as a version 1 receiver answers",
      (answered) => without(answered, "ct"),
    ],
    ["with an empty ciphertext", (answered) => ({ ...answered, ct: "" })],
    [
      "with a ciphertext one byte short",
      (answered) => ({ ...answered, ct: oneShort(answered.ct) }),
    ],
    ["with a ciphertext one byte long", (answered) => ({ ...answered, ct: oneLong(answered.ct) })],
    [
      "with a ciphertext changed on the way",
      (answered) => ({ ...answered, ct: oneBitChanged(answered.ct) }),
    ],
  ])("%s is a mismatch, and the link is not delivered", async (_, handOn) => {
    const relay = fakeRelay();
    relay.handOn = handOn;

    const sending = await startSending(LINK);
    const receiving = receiveWithCode(sending.code).catch((err: unknown) => err);
    const failure = await sending.done.catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(CodeMismatchError);
    expect(describeSendError(failure)).toBe("The code didn't match. Start again for a new code.");
    expect(relay.log).not.toContain("deliver");
    expect(relay.closes()).toEqual(["close mismatch"]);
    expect(await receiving).toBeInstanceOf(CodeMismatchError);
  });
});

describe("a relay that refuses a transfer for its version", () => {
  afterEach(() => vi.restoreAllMocks());

  const refusal = (reason: string) =>
    json(400, { error: "words nobody here reads", details: { reason } });

  it("tells a receiver that is behind to reload, and leaves the transfer as it was", async () => {
    const relay = fakeRelay();
    relay.refuse = refusal("client_too_old");

    const failure = await receiveWithCode("7-acid-rocket").catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(ApiError);
    expect(describeReceiveError(failure)).toBe(
      "This page is out of date. Reload it and try again.",
    );
    expect(relay.log).toEqual(["claim"]);
  });

  it("tells a receiver that the sender is behind, and leaves the transfer as it was", async () => {
    const relay = fakeRelay();
    relay.refuse = refusal("peer_too_old");

    const failure = await receiveWithCode("7-acid-rocket").catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(ApiError);
    expect(describeReceiveError(failure)).toBe(
      "The sender's Secretli is out of date. Once they have updated it, or reloaded the page in their browser, ask for a new code.",
    );
    expect(relay.log).toEqual(["claim"]);
  });

  it("tells a sender that is behind to copy the link, since a reload would lose it", async () => {
    const relay = fakeRelay();
    relay.refuse = refusal("client_too_old");

    const failure = await startSending(LINK).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(ApiError);
    expect(describeSendError(failure)).toBe(
      "This page is out of date and can't send with a code. Copy the link instead: reloading would lose it.",
    );
    expect(relay.log).toEqual(["open"]);
  });
});

describe("a sender's own deadline", () => {
  afterEach(() => vi.restoreAllMocks());

  it("ends the wait, whatever the relay says, and closes the transfer", async () => {
    const relay = fakeRelay();
    // A relay that says the transfer lives an hour, and nobody answers.
    relay.expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();

    const started = Date.now();
    const sending = await startSending(LINK, 50);

    expect(sending.expiresAt).toBeLessThanOrEqual(started + 1_000);
    await expect(sending.done).rejects.toEqual(new TransferEndedError("expired"));
    expect(describeSendError(new TransferEndedError("expired"))).toBe(
      "Nobody entered the code in time. Start again for a new code.",
    );
    expect(relay.closes()).toEqual(["close cancelled"]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("does not stop a hand-over that ends in time", async () => {
    fakeRelay();

    const sending = await startSending(LINK, 5_000);
    await expect(receiveWithCode(sending.code)).resolves.toBe(LINK);
    await expect(sending.done).resolves.toBeUndefined();
  });
});
