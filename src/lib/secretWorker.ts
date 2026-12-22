import type { DecryptedEntry, SecretMeta } from "@secretli/format";
import {
  type BundleContents,
  DirectSecretWork,
  type NewSecret,
  type PasswordEntry,
  type SealedPart,
  type SecretWork,
  type WorkHelp,
} from "./secretWork";
import type { FromWorker, ToWorker, WorkMethod } from "./secretWorkPort";

/** A worker that hasn't started by then is given up on. */
export const WORKER_START_MS = 10_000;

export interface AbortableHelp extends WorkHelp {
  /** Ends the wait for this call at once; what the worker still does for it is dropped. */
  readonly signal?: AbortSignal;
}

interface Call {
  readonly help: AbortableHelp;
  readonly resolve: (result: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

function aborted(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

/**
 * SecretWork in a worker of its own, so that the page stays smooth however
 * much there is to encrypt or decrypt. One secret, one worker: it holds the
 * keys and the opened bundle, and close() ends it with all of them. Where no
 * worker starts, the work is done on the page: slower to look at, but it
 * works.
 */
export class SecretWorker implements SecretWork {
  private readonly started: Promise<Worker | null>;
  private settleStart: (worker: Worker | null) => void = () => {};
  private worker: Worker | null = null;
  private direct: DirectSecretWork | null = null;
  private readonly calls = new Map<number, Call>();
  private lastID = 0;
  /** Why no call is taken any more. */
  private ended: Error | null = null;

  constructor() {
    this.started = new Promise((resolve) => {
      this.settleStart = resolve;
    });
    this.start();
  }

  seal(files: readonly File[], type: SecretMeta["type"], password: string): Promise<NewSecret> {
    return this.call("seal", [files, type, password]);
  }

  nextPart(partSize: number, help?: AbortableHelp): Promise<SealedPart | null> {
    return this.call("nextPart", [partSize], help);
  }

  unlock(shareSecret: string, entry?: PasswordEntry): Promise<string> {
    return this.call("unlock", [shareSecret, entry]);
  }

  open(size: number, help: AbortableHelp): Promise<BundleContents> {
    return this.call("open", [size], help);
  }

  decryptFiles(
    indices: readonly number[],
    maxCoalescedPlaintextBytes: number | undefined,
    help: AbortableHelp,
  ): Promise<DecryptedEntry[]> {
    return this.call("decryptFiles", [indices, maxCoalescedPlaintextBytes], help);
  }

  readFile(
    index: number,
    offset: number,
    length: number,
    help: AbortableHelp,
  ): Promise<Uint8Array<ArrayBuffer>> {
    return this.call("readFile", [index, offset, length], help);
  }

  /** Stops the worker in the middle of whatever it does. */
  close() {
    this.end(aborted());
  }

  private start() {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./secretWork.worker.ts", import.meta.url), {
        type: "module",
      });
    } catch {
      this.settleStart(null);
      return;
    }
    this.worker = worker;
    const giveUp = () => {
      worker.terminate();
      this.worker = null;
      this.settleStart(null);
    };
    const timer = setTimeout(giveUp, WORKER_START_MS);
    // Not there any more after a deploy, or blocked: the script never ran.
    worker.onerror = () => {
      clearTimeout(timer);
      giveUp();
    };
    worker.onmessage = () => {
      clearTimeout(timer);
      worker.onmessage = (event: MessageEvent<FromWorker>) => this.receive(event.data);
      worker.onerror = () => this.end(new Error("the worker stopped"));
      this.settleStart(worker);
    };
  }

  private async call<M extends WorkMethod>(
    method: M,
    args: readonly unknown[],
    help: AbortableHelp = {},
  ): Promise<Awaited<ReturnType<SecretWork[M]>>> {
    const worker = await this.started;
    if (this.ended) throw this.ended;
    if (help.signal?.aborted) throw aborted();

    const id = ++this.lastID;
    const { signal } = help;
    let onAbort = () => {};
    try {
      const result = await new Promise<unknown>((resolve, reject) => {
        this.calls.set(id, { help, resolve, reject });
        onAbort = () => reject(aborted());
        signal?.addEventListener("abort", onAbort, { once: true });
        if (worker) {
          this.send({ id, method, args });
          return;
        }
        this.direct ??= new DirectSecretWork();
        const work = this.direct[method] as (...args: unknown[]) => Promise<unknown>;
        work.call(this.direct, ...args, help).then(resolve, reject);
      });
      return result as Awaited<ReturnType<SecretWork[M]>>;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.calls.delete(id);
    }
  }

  private send(message: ToWorker, transfer: Transferable[] = []) {
    this.worker?.postMessage(message, transfer);
  }

  private receive(message: FromWorker) {
    if ("ready" in message) return;
    const { id } = message;
    const call = this.calls.get(id);
    if ("wants" in message) {
      void this.answerRange(id, message.wants, call);
    } else if ("progress" in message) {
      call?.help.onProgress?.(message.progress);
    } else if ("result" in message) {
      call?.resolve(message.result);
    } else {
      call?.reject(new Error(message.error));
    }
  }

  /**
   * Fetches a range for the worker. A failure ends the call here, with the
   * error as it is: on its way through the worker it would lose its class.
   */
  private async answerRange(
    id: number,
    { start, end }: { start: number; end: number },
    call?: Call,
  ) {
    let range: Uint8Array | null = null;
    try {
      range = (await call?.help.fetchRange?.(start, end)) ?? null;
    } catch (err) {
      call?.reject(err);
    }
    // The answer to a range nobody waits for lets the worker drop the call.
    if (range) this.send({ id, range }, [range.buffer as ArrayBuffer]);
    else this.send({ id, range: null });
  }

  private end(reason: Error) {
    if (this.ended) return;
    this.ended = reason;
    this.worker?.terminate();
    this.worker = null;
    this.settleStart(null);
    for (const call of this.calls.values()) call.reject(reason);
  }
}
