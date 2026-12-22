/**
 * What the page and the worker say to each other, and the worker's end of it.
 * The page's end is SecretWorker. A call and everything about it carry the
 * same id. Bytes are transferred, never copied; files and blobs are handles.
 */
import type { SecretWork, WorkHelp } from "./secretWork";

export type WorkMethod = keyof SecretWork;

export type ToWorker =
  | { readonly id: number; readonly method: WorkMethod; readonly args: readonly unknown[] }
  /** The range the call wanted, or null: it couldn't be read, or nobody waits for it any more. */
  | { readonly id: number; readonly range: Uint8Array | null };

export type FromWorker =
  /** The first message: the worker's script has loaded and runs. */
  | { readonly ready: true }
  | { readonly id: number; readonly wants: { readonly start: number; readonly end: number } }
  | { readonly id: number; readonly progress: number }
  | { readonly id: number; readonly result: unknown }
  | { readonly id: number; readonly error: string };

/** The global scope of a worker, as far as it is needed here. */
export interface WorkerPort {
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
  postMessage(message: FromWorker, options?: { transfer?: Transferable[] }): void;
}

/** The buffers a result hands over: a piece of a file, or a part's bytes. */
function buffersOf(result: unknown): Transferable[] {
  const bytes =
    result instanceof Uint8Array ? result : (result as { bytes?: unknown } | null)?.bytes;
  return bytes instanceof Uint8Array ? [bytes.buffer as ArrayBuffer] : [];
}

/** Answers the page's calls with this work, for as long as the worker lives. */
export function serveSecretWork(port: WorkerPort, work: SecretWork) {
  // A call wants one range at a time.
  const waiting = new Map<number, (range: Uint8Array | null) => void>();

  async function answer(id: number, method: WorkMethod, args: readonly unknown[]) {
    const help: WorkHelp = {
      fetchRange: (start, end) =>
        new Promise((resolve, reject) => {
          waiting.set(id, (range) =>
            range ? resolve(range) : reject(new Error("the range could not be read")),
          );
          port.postMessage({ id, wants: { start, end } });
        }),
      onProgress: (progress) => port.postMessage({ id, progress }),
    };
    try {
      const call = work[method] as (...args: unknown[]) => Promise<unknown>;
      const result = await call.call(work, ...args, help);
      port.postMessage({ id, result }, { transfer: buffersOf(result) });
    } catch (err) {
      port.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  port.onmessage = ({ data }) => {
    if ("method" in data) {
      void answer(data.id, data.method, data.args);
      return;
    }
    const settle = waiting.get(data.id);
    waiting.delete(data.id);
    settle?.(data.range);
  };
  port.postMessage({ ready: true });
}
