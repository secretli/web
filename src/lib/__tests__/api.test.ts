import {
  ApiError,
  abortUploadSession,
  awaitTransferAnswer,
  awaitTransferDelivery,
  claimTransfer,
  closeTransfer,
  completeUploadSession,
  deleteSecret,
  getSecretMetadata,
  isTransientStatus,
  MAX_TRANSIENT_ATTEMPTS,
  openTransfer,
  postTransferAnswer,
  postTransferDelivery,
  retrieveSecretRange,
  retryDelayMs,
  type StartUploadSessionParams,
  startRetrievalSession,
  startUploadSession,
  TRANSFER_PATIENCE_MS,
  TRANSFER_VERSION,
  uploadSessionPart,
  withTransientRetry,
} from "../api";

// Records how long the retries would wait, without waiting.
const waits = vi.hoisted(() => ({ wait: vi.fn(async (_ms: number, _signal?: AbortSignal) => {}) }));
vi.mock("../wait", () => waits);

beforeEach(() => {
  waits.wait.mockClear();
});

describe("ApiError", () => {
  it("has correct name, status, and message", () => {
    const err = new ApiError(404, "Not found");
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("ApiError");
    expect(err.status).toBe(404);
    expect(err.message).toBe("Not found");
  });

  it("has zero status for network errors", () => {
    const err = new ApiError(0, "Network error");
    expect(err.status).toBe(0);
  });
});

describe("request helper (via deleteSecret)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("throws ApiError with server error message", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
    );

    try {
      await deleteSecret("pub-id", "meta-tok", "del-tok");
      expect.unreachable("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).status).toBe(401);
      expect((e as ApiError).message).toMatch(/^unauthorized \(request id: .+\)$/);
      expect((e as ApiError).requestId).toBeTruthy();
    }
  });

  it("throws ApiError with fallback message when body is not JSON", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Internal Server Error", { status: 500 }),
    );

    try {
      await deleteSecret("pub-id", "meta-tok", "del-tok");
      expect.unreachable("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).status).toBe(500);
      expect((e as ApiError).message).toMatch(/^Request failed \(500\) \(request id: .+\)$/);
      expect((e as ApiError).requestId).toBeTruthy();
    }
  });

  it("throws ApiError on network failure", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));

    try {
      await deleteSecret("pub-id", "meta-tok", "del-tok");
      expect.unreachable("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      expect((e as ApiError).status).toBe(0);
      expect((e as ApiError).message).toContain("Network error");
      expect((e as ApiError).requestId).toBeTruthy();
    }
  });

  it("returns undefined for 204 responses", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));

    const result = await deleteSecret("pub-id", "meta-tok", "del-tok");
    expect(result).toBeUndefined();
  });
});

describe("withTransientRetry", () => {
  const waited = () => waits.wait.mock.calls.map(([ms]) => ms);

  it("waits longer each time, up to 8 seconds, for about 30 seconds in all", async () => {
    const attempt = vi.fn(async () => {
      throw new ApiError(0, "Network error");
    });
    const onRetry = vi.fn();

    await expect(withTransientRetry(attempt, undefined, onRetry)).rejects.toMatchObject({
      status: 0,
    });

    expect(waited()).toEqual([250, 500, 1000, 2000, 4000, 8000, 8000, 8000]);
    expect(attempt).toHaveBeenCalledTimes(9);
    // The last failure is final, so nobody is told it will be retried.
    expect(onRetry).toHaveBeenCalledTimes(8);
  });

  it("waits as long as the server asks, but never less than it would by itself", async () => {
    const answers = ["5", "0", "garbage", undefined];
    const attempt = vi.fn(async () => {
      if (answers.length === 0) return "done";
      throw new ApiError(503, "busy", undefined, answers.shift());
    });

    await expect(withTransientRetry(attempt)).resolves.toBe("done");

    expect(waited()).toEqual([5000, 500, 1000, 2000]);
  });

  it("gives three tries even when the server asks for long waits", async () => {
    const attempt = vi.fn(async () => {
      throw new ApiError(429, "slow down", undefined, "60");
    });

    await expect(withTransientRetry(attempt)).rejects.toMatchObject({ status: 429 });

    expect(waited()).toEqual([TRANSFER_PATIENCE_MS, TRANSFER_PATIENCE_MS]);
    expect(attempt).toHaveBeenCalledTimes(MAX_TRANSIENT_ATTEMPTS);
  });

  it("takes a client error, or anything else, for final", async () => {
    for (const err of [new ApiError(403, "no"), new Error("a bug")]) {
      const attempt = vi.fn(async () => {
        throw err;
      });
      await expect(withTransientRetry(attempt)).rejects.toBe(err);
      expect(attempt).toHaveBeenCalledTimes(1);
    }
    expect(waits.wait).not.toHaveBeenCalled();
  });

  it("tries nothing more once aborted, and hands the signal to the waits", async () => {
    const controller = new AbortController();
    const attempt = vi.fn(async () => {
      controller.abort();
      throw new ApiError(0, "Network error");
    });

    await expect(withTransientRetry(attempt, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });

    expect(attempt).toHaveBeenCalledTimes(1);
    expect(waits.wait).toHaveBeenCalledWith(250, controller.signal);
  });
});

describe("retrieval sessions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts a retrieval session with blob token header", async () => {
    const response = {
      session_token: "session-token",
      blob_size: 123,
      expires_at: "2026-05-11T12:00:00Z",
      burn_after_read: true,
    };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify(response), { status: 201 }));

    await expect(startRetrievalSession("pub-id", "blob-token", "chosen")).resolves.toEqual(
      response,
    );
    const call = fetchSpy.mock.calls[0];
    expect(call[0]).toBe("/api/v1/secrets/pub-id/retrieval-session");
    expect(call[1]).toEqual(expect.objectContaining({ method: "POST" }));
    expectHeader(call[1], "X-Blob-Token", "blob-token");
    expectHeader(call[1], "X-Session-Token", "chosen");
    expectHeader(call[1], "X-Request-ID");
    expect(new Headers(call[1]?.headers).has("X-Deletion-Token")).toBe(false);
  });

  it("asks again with the same session token when the answer to an opening is lost", async () => {
    const response = { session_token: "chosen", blob_size: 123 };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("connection reset"))
      .mockResolvedValueOnce(new Response("oops", { status: 502 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(response), { status: 201 }));

    await expect(startRetrievalSession("pub-id", "blob-token", "chosen")).resolves.toEqual(
      response,
    );

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchSpy.mock.calls) expectHeader(init, "X-Session-Token", "chosen");
  });

  it.each([400, 403, 404, 409])("takes a %s to an opening for an answer", async (status) => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ error: "no" }), { status }));

    await expect(startRetrievalSession("pub-id", "blob-token", "chosen")).rejects.toMatchObject({
      status,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("sends the deletion token along when the owner opens their own secret", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 201 }));

    await startRetrievalSession("pub-id", "blob-token", "chosen", "deletion-token");

    expectHeader(fetchSpy.mock.calls[0][1], "X-Blob-Token", "blob-token");
    expectHeader(fetchSpy.mock.calls[0][1], "X-Deletion-Token", "deletion-token");
  });

  it("retrieves a byte range with bearer session and range headers", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(bytes, {
        status: 206,
        headers: { "Content-Range": "bytes 5-7/20" },
      }),
    );

    const result = await retrieveSecretRange("pub-id", "session-token", 5, 7);
    expect(result).toEqual(bytes);
    const call = fetchSpy.mock.calls[0];
    expect(call[0]).toBe("/api/v1/secrets/pub-id/blob");
    expect(call[1]).toEqual(expect.objectContaining({ method: "GET" }));
    expectHeader(call[1], "Authorization", "Bearer session-token");
    expectHeader(call[1], "Range", "bytes=5-7");
    expectHeader(call[1], "X-Request-ID");
  });

  it("tells the session's new end as soon as a range answers", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    let sendBody = () => {};
    const body = new ReadableStream({
      start(controller) {
        sendBody = () => {
          controller.enqueue(bytes);
          controller.close();
        };
      },
    });
    const end = "2026-12-22T12:30:00Z";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(body, { status: 206, headers: { "X-Session-Expires-At": end } }),
    );
    const onSessionExpiry = vi.fn();

    const range = retrieveSecretRange("pub-id", "session-token", 0, 2, { onSessionExpiry });
    await vi.waitFor(() => expect(onSessionExpiry).toHaveBeenCalledWith(end));
    sendBody();
    await expect(range).resolves.toEqual(bytes);
  });

  it.each([undefined, "", "soon"])(
    "says nothing about the session's end when the server doesn't (%s)",
    async (value) => {
      const headers = value === undefined ? undefined : { "X-Session-Expires-At": value };
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(new Uint8Array([1]), { status: 206, headers }),
      );
      const onSessionExpiry = vi.fn();

      await retrieveSecretRange("pub-id", "session-token", 0, 0, { onSessionExpiry });

      expect(onSessionExpiry).not.toHaveBeenCalled();
    },
  );

  it("rejects non-partial range responses", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new Uint8Array([1, 2, 3])));

    await expect(retrieveSecretRange("pub-id", "session-token", 5, 7)).rejects.toMatchObject({
      status: 200,
      requestId: expect.any(String),
    });
  });

  it("retries a range request after a transient failure", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("connection reset"))
      .mockResolvedValueOnce(new Response("oops", { status: 503, headers: { "Retry-After": "0" } }))
      .mockResolvedValueOnce(new Response(new Uint8Array([9, 8, 7]), { status: 206 }));

    const onRetry = vi.fn();
    const result = await retrieveSecretRange("pub-id", "session-token", 0, 2, { onRetry });
    expect(result).toEqual(new Uint8Array([9, 8, 7]));
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("retries a range request whose body was cut off", async () => {
    const cutOff = new ReadableStream({
      start(controller) {
        controller.error(new TypeError("terminated"));
      },
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(cutOff, { status: 206 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([4, 5, 6]), { status: 206 }));

    const result = await retrieveSecretRange("pub-id", "session-token", 0, 2);
    expect(result).toEqual(new Uint8Array([4, 5, 6]));
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not retry a range request that failed with a client error", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(JSON.stringify({ error: "invalid session" }), { status: 403 }),
      );

    await expect(retrieveSecretRange("pub-id", "session-token", 0, 2)).rejects.toMatchObject({
      status: 403,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("stops a range request that is aborted while it runs", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const controller = new AbortController();

    const range = retrieveSecretRange("pub-id", "session-token", 0, 2, {
      signal: controller.signal,
    });
    controller.abort();
    await expect(range).rejects.toMatchObject({ name: "AbortError" });
  });

  it("carries the server's Retry-After on the error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "rate limit exceeded" }), {
        status: 429,
        headers: { "Retry-After": "60" },
      }),
    );

    // Quick requests don't retry by themselves: whoever sends one may.
    await expect(completeUploadSession("session", "token")).rejects.toMatchObject({
      status: 429,
      retryAfter: "60",
    });
  });

  it("classifies transient statuses and honours Retry-After", () => {
    expect([0, 429, 500, 503].every(isTransientStatus)).toBe(true);
    expect([400, 403, 404, 409, 413].some(isTransientStatus)).toBe(false);
    expect(retryDelayMs(1)).toBe(250);
    expect(retryDelayMs(2)).toBe(500);
    expect(retryDelayMs(1, "2")).toBe(2000);
    expect(retryDelayMs(1, "9999")).toBe(30_000);
    expect(retryDelayMs(3, "garbage")).toBe(750);
  });
});

describe("getSecretMetadata", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([true, false])("returns metadata with encrypted_meta (opened: %s)", async (opened) => {
    const mockResponse = {
      encrypted_meta: "v2$nonce$cipher",
      blob_size: 2048,
      burn_after_read: false,
      expires_at: "2026-03-01T00:00:00Z",
      created_at: "2026-02-28T00:00:00Z",
      opened,
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(mockResponse), { status: 200 }),
    );

    const result = await getSecretMetadata("pub-id", "meta-token");
    expect(result).toEqual(mockResponse);
  });
});

describe("upload sessions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("starts an upload session through the v1 API", async () => {
    const params: StartUploadSessionParams = {
      public_id: "pub-id",
      metadata_token: "meta-token",
      blob_token: "blob-token",
      deletion_token: "delete-token",
      encrypted_meta: "v2$nonce$cipher",
      expiration: "1d",
      burn_after_read: false,
      blob_size: 70 * 1024 * 1024,
    };
    const response = {
      session_id: "session-id",
      upload_token: "upload-token",
      public_id: params.public_id,
      part_size: 32 * 1024 * 1024,
      blob_size: params.blob_size,
      expires_at: "2026-05-15T12:00:00Z",
      upload_expires_at: "2026-05-16T12:00:00Z",
      state: "pending",
      uploaded_parts: [],
    };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify(response), { status: 201 }));

    await expect(startUploadSession(params)).resolves.toEqual(response);

    const call = fetchSpy.mock.calls[0];
    expect(call[0]).toBe("/api/v1/secrets/uploads");
    expect(call[1]).toEqual(
      expect.objectContaining({
        method: "POST",
      }),
    );
    expectHeader(call[1], "Content-Type", "application/json");
    expectHeader(call[1], "X-Request-ID");
    expect(JSON.parse(call[1]?.body as string)).toEqual(params);
  });

  it("uploads a multipart part with offset, size, and hash headers, reporting what it sent", async () => {
    const response = { part_number: 2, offset: 5, size: 3, sha256: "hash", etag: "etag-2" };
    const blob = new Blob(["abc"]);
    const xhr = installFakeXHR({ status: 200, body: JSON.stringify(response) });
    const sent: number[] = [];

    await expect(
      uploadSessionPart("session-id", "upload-token", 2, 5, blob, "hash", undefined, (n) =>
        sent.push(n),
      ),
    ).resolves.toEqual(response);

    const request = xhr.last();
    expect(request.method).toBe("PUT");
    expect(request.url).toBe("/api/v1/secrets/uploads/session-id/parts/2");
    expect(request.body).toBe(blob);
    expect(request.headers.get("Authorization")).toBe("Bearer upload-token");
    expect(request.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(request.headers.get("X-Part-Offset")).toBe("5");
    expect(request.headers.get("X-Part-Size")).toBe("3");
    expect(request.headers.get("X-Part-SHA256")).toBe("hash");
    expect(request.headers.get("X-Request-ID")).toBeTruthy();
    expect(sent).toEqual([3]);
  });

  it("fails a part upload the way other requests fail", async () => {
    installFakeXHR({
      status: 429,
      body: JSON.stringify({ error: "too many parts" }),
      headers: { "Retry-After": "5" },
    });
    const err = await uploadSessionPart("s", "t", 1, 0, new Blob(["a"]), "h").catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(429);
    expect(err.retryAfter).toBe("5");
    expect(err.message).toContain("too many parts");

    installFakeXHR({ networkError: true });
    const lost = await uploadSessionPart("s", "t", 1, 0, new Blob(["a"]), "h").catch((e) => e);
    expect(lost).toBeInstanceOf(ApiError);
    expect(lost.status).toBe(0);

    installFakeXHR({ status: 200, body: "{}", hang: true });
    const controller = new AbortController();
    const pending = uploadSessionPart("s", "t", 1, 0, new Blob(["a"]), "h", controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("completes and aborts upload sessions through the v1 API", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ expires_at: "2026-05-15T12:00:00Z" }), { status: 201 }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await expect(completeUploadSession("session-id", "upload-token")).resolves.toEqual({
      expires_at: "2026-05-15T12:00:00Z",
    });
    await expect(abortUploadSession("session-id", "upload-token")).resolves.toBeUndefined();

    expect(fetchSpy.mock.calls[0][0]).toBe("/api/v1/secrets/uploads/session-id/complete");
    expect(fetchSpy.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        method: "POST",
      }),
    );
    expectHeader(fetchSpy.mock.calls[0][1], "Authorization", "Bearer upload-token");
    expectHeader(fetchSpy.mock.calls[0][1], "X-Request-ID");
    expect(fetchSpy.mock.calls[1][0]).toBe("/api/v1/secrets/uploads/session-id");
    expect(fetchSpy.mock.calls[1][1]).toEqual(
      expect.objectContaining({
        method: "DELETE",
      }),
    );
    expectHeader(fetchSpy.mock.calls[1][1], "Authorization", "Bearer upload-token");
    expectHeader(fetchSpy.mock.calls[1][1], "X-Request-ID");
  });
});

describe("deleteSecret", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends DELETE with token headers", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));

    const result = await deleteSecret("pub-id", "meta-tok", "del-tok");
    expect(result).toBeUndefined();

    const call = fetchSpy.mock.calls[0];
    expect(call[0]).toBe("/api/v1/secrets/pub-id");
    expect(call[1]).toEqual(expect.objectContaining({ method: "DELETE" }));
    expectHeader(call[1], "X-Metadata-Token", "meta-tok");
    expectHeader(call[1], "X-Deletion-Token", "del-tok");
    expectHeader(call[1], "X-Request-ID");
  });
});

describe("short-code transfers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips the HTTP cache on every relay request", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("{}", { status: 200 }));

    await openTransfer("transfer-id", "offer", "key");
    await claimTransfer(7);
    await postTransferAnswer("transfer-id", "token", { share: "s", ct: "t", confirmation: "c" });
    await awaitTransferAnswer("transfer-id", "token");
    await postTransferDelivery("transfer-id", "token", "sealed");
    await awaitTransferDelivery("transfer-id", "token");
    await closeTransfer("transfer-id", "token", "cancelled");

    expect(fetchSpy).toHaveBeenCalledTimes(7);
    for (const [, init] of fetchSpy.mock.calls) {
      expect(init?.cache).toBe("no-store");
    }
  });

  it("opens and claims a transfer as version 2, and sends the key and the ciphertext", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("{}", { status: 200 }));

    await openTransfer("transfer-id", "offer", "key");
    await claimTransfer(7);
    await postTransferAnswer("transfer-id", "token", { share: "s", ct: "t", confirmation: "c" });

    const sent = fetchSpy.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))]);
    expect(sent).toEqual([
      [
        "/api/v1/transfers",
        { transfer_id: "transfer-id", offer: "offer", version: TRANSFER_VERSION, ek: "key" },
      ],
      ["/api/v1/transfers/claim", { nameplate: 7, version: TRANSFER_VERSION }],
      ["/api/v1/transfers/transfer-id/answer", { share: "s", ct: "t", confirmation: "c" }],
    ]);
    expect(TRANSFER_VERSION).toBe(2);
  });

  it("reads a claim and an answer whole, and hands them on as they are without their version 2 parts", async () => {
    const claimed = {
      transfer_id: "transfer-id",
      receiver_token: "token",
      version: 2,
      offer: "offer",
      ek: "key",
      expires_at: "2026-12-04T10:10:00Z",
    };
    const fromBefore = { ...claimed, version: undefined, ek: undefined };
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(claimed), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(fromBefore), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ share: "s", ct: "t", confirmation: "c" }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ share: "s", confirmation: "c" }), { status: 200 }),
      );

    await expect(claimTransfer(7)).resolves.toEqual(claimed);
    const older = await claimTransfer(7);
    expect(older.version).toBeUndefined();
    expect(older.ek).toBeUndefined();
    await expect(awaitTransferAnswer("transfer-id", "token")).resolves.toEqual({
      share: "s",
      ct: "t",
      confirmation: "c",
    });
    const olderAnswer = await awaitTransferAnswer("transfer-id", "token");
    expect(olderAnswer?.ct).toBeUndefined();
  });

  it("carries the reason of a refused claim in the error's details", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "refused", details: { reason: "peer_too_old" } }), {
        status: 400,
      }),
    );

    const failure = await claimTransfer(7).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).status).toBe(400);
    expect((failure as ApiError).details).toEqual({ reason: "peer_too_old" });
  });
});

function expectHeader(init: RequestInit | undefined, name: string, value?: string) {
  expect(init?.headers).toBeInstanceOf(Headers);
  const headers = init?.headers as Headers;
  if (value === undefined) {
    expect(headers.get(name)).toBeTruthy();
    return;
  }
  expect(headers.get(name)).toBe(value);
}

interface FakeXHRResponse {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  networkError?: boolean;
  /** Never answers, so only an abort ends it. */
  hang?: boolean;
}

/** Stands in for XMLHttpRequest, answering every request with the same response. */
function installFakeXHR(response: FakeXHRResponse) {
  const requests: FakeXHR[] = [];
  class FakeXHR {
    method = "";
    url = "";
    body: unknown;
    headers = new Headers();
    status = 0;
    responseText = "";
    upload: { onprogress: ((e: { loaded: number }) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    open(method: string, url: string) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(name: string, value: string) {
      this.headers.set(name, value);
    }
    getResponseHeader(name: string) {
      return response.headers?.[name] ?? null;
    }
    abort() {
      this.onabort?.();
    }
    send(body: unknown) {
      this.body = body;
      requests.push(this);
      if (response.hang) return;
      queueMicrotask(() => {
        if (response.networkError) {
          this.onerror?.();
          return;
        }
        this.upload.onprogress?.({ loaded: (body as Blob).size });
        this.status = response.status ?? 200;
        this.responseText = response.body ?? "";
        this.onload?.();
      });
    }
  }
  vi.stubGlobal("XMLHttpRequest", FakeXHR);
  return { last: () => requests[requests.length - 1] };
}
