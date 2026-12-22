import { wait } from "../wait";

describe("wait", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves after the time has passed", async () => {
    vi.useFakeTimers();
    const done = vi.fn();
    const waiting = wait(1000).then(done);
    await vi.advanceTimersByTimeAsync(999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(done).toHaveBeenCalledOnce();
  });

  it("stops at once when aborted, before or while waiting", async () => {
    const controller = new AbortController();
    const waiting = wait(10 * 60_000, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    await expect(wait(10 * 60_000, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});
