import {
  type BundleEntry,
  DOWNLOAD_ALL_BUNDLE_COALESCED_PLAINTEXT_BYTES,
  isShareFragment,
  KeySet,
  MAX_BUNDLE_COALESCED_PLAINTEXT_BYTES,
  type SecretMeta,
  UnknownPasswordKdfError,
} from "@secretli/format";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { Downloading, DownloadProgress } from "../components/retrieve/BundleDownload";
import BundleDownload, { windowClosedMessage } from "../components/retrieve/BundleDownload";
import LinkPrompt from "../components/retrieve/LinkPrompt";
import {
  RetrieveError,
  RetrieveLoading,
  ShareDeleted,
} from "../components/retrieve/RetrieveStatus";
import ShareDetails from "../components/retrieve/ShareDetails";
import TextResult from "../components/retrieve/TextResult";
import { usePageTitle } from "../hooks/usePageTitle";
import {
  ApiError,
  deleteSecret,
  getSecretMetadata,
  isTransientStatus,
  retrieveSecretRange,
  type SecretMetadataResponse,
} from "../lib/api";
import { inBlocks } from "../lib/blockRanges";
import { chooseDiskFiles, type DiskFile, isLargeFile } from "../lib/diskFile";
import { saveFilesSequentially } from "../lib/download";
import { downloadBatches } from "../lib/downloadBatches";
import { displayName, downloadName } from "../lib/fileNames";
import { formatSize } from "../lib/format";
import { GONE_TITLE, goneMessage } from "../lib/gone";
import { BlobTokenRejectedError, RetrievalSession } from "../lib/retrievalSession";
import type { BundleContents } from "../lib/secretWork";
import { type AbortableHelp, SecretWorker } from "../lib/secretWorker";
import { textToShow } from "../lib/textPreview";

/** The server has no secret for this link and cannot tell why (see goneMessage). */
function notFound(owner: boolean): { title: string; message: string; owner: boolean } {
  return {
    title: GONE_TITLE,
    message: goneMessage(owner),
    owner,
  };
}

/** The fragment is not a share link, typically because it was cut off when copied. */
const DAMAGED = {
  title: "This link is damaged",
  message: "This link is incomplete or damaged. Check that you copied all of it.",
};

const UNKNOWN_FORMAT = {
  title: "This link can't be opened here",
  message: "It uses a format this version of Secretli doesn't understand.",
};

/** Only a newer version derives passwords in a way this one doesn't know. */
const NEWER_VERSION = {
  title: "This page is out of date",
  message:
    "The secret was made with a newer version of Secretli. Reload this page, then open the link again.",
};

/** An error page for everything the other titles don't cover. */
function failed(message: string, owner: boolean): State {
  return { stage: "error", title: "Something went wrong", message, owner };
}

/**
 * Everything derived from the URL fragment. The keys to the content are the
 * worker's business; they may depend on a password.
 */
interface ShareIdentity {
  readonly baseKeySet: KeySet;
  readonly deletionToken: string;
  /** Needed to derive the keys to the content. */
  readonly shareSecret: string;
  /**
   * Outlives a failure while opening or reading: it must not throw away the
   * only chance to read a one-time secret.
   */
  readonly session: RetrievalSession;
}

interface DecryptedMeta {
  serverMeta: SecretMetadataResponse;
  clientMeta: SecretMeta;
}

type State =
  | { stage: "prompt" }
  | { stage: "loading" }
  | { stage: "confirm"; identity: ShareIdentity; meta: DecryptedMeta }
  | {
      stage: "decrypted";
      identity: ShareIdentity;
      text: string;
      /** The whole text, when it is too long to show all of it. */
      whole?: Blob;
      burnAfterRead: boolean;
    }
  | {
      stage: "bundle-ready";
      identity: ShareIdentity;
      /** Opened in the worker, which reads it through this session. */
      bundle: BundleContents;
      sessionToken: string;
      /** The size of the encrypted bundle, as the session names it. */
      blobSize: number;
      burnAfterRead: boolean;
    }
  | { stage: "deleted" }
  | { stage: "error"; title: string; message: string; owner: boolean };

/** What the password field says after a wrong password. */
function wrongPassword(attemptsLeft?: number): string {
  if (attemptsLeft === undefined) return "Wrong password. Try again.";
  return `Wrong password. ${attemptsLeft} ${attemptsLeft === 1 ? "try" : "tries"} left before the secret is deleted.`;
}

/** The retrieval session ran out before the share could be read. */
class RetrievalSessionExpiredError extends Error {
  readonly burnAfterRead: boolean;

  constructor(burnAfterRead: boolean) {
    super("retrieval session expired");
    this.burnAfterRead = burnAfterRead;
  }
}

/** How far decrypting has come, for the progress row. */
function downloadProgress(decryptedBytes: number, totalBytes: number): DownloadProgress {
  const done = Math.min(decryptedBytes, totalBytes);
  return {
    fraction: totalBytes > 0 ? done / totalBytes : 1,
    label: `${formatSize(done)} / ${formatSize(totalBytes)}`,
  };
}

/** Strips the share secret from the address bar so it does not linger in history. */
function stripFragmentFromLocation() {
  if (!window.location.hash) return;
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
}

export default function RetrievePage() {
  // Read the fragment exactly once: it is removed from the address bar as soon
  // as it has been parsed, and effects may run more than once in development.
  const initialHashRef = useRef(window.location.hash.slice(1));
  const [state, setState] = useState<State>(
    initialHashRef.current ? { stage: "loading" } : { stage: "prompt" },
  );
  usePageTitle("Open a secret");
  const [revealing, setRevealing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [downloading, setDownloading] = useState<Downloading | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  // A range failed for a moment and is being asked for again.
  const [retrying, setRetrying] = useState(false);
  // Decrypted files stay in memory, so saving one again fetches nothing.
  const [decryptedFiles, setDecryptedFiles] = useState<ReadonlyMap<number, Blob>>(new Map());
  // What has arrived of large files that aren't complete, in order.
  const arrivedPartsRef = useRef(new Map<number, Blob[]>());
  const [savedFiles, setSavedFiles] = useState<ReadonlySet<number>>(new Set());
  // When the download window closes; every range read moves it on.
  const [sessionExpiresAt, setSessionExpiresAt] = useState("");
  // What the page is opening or downloading, to stop it: transfers keep
  // trying for a while, and nothing should for a page that is gone.
  const runningRef = useRef<AbortController | null>(null);
  // Derives the keys and decrypts, from the first click on; holds the opened
  // bundle until the page goes.
  const workerRef = useRef<SecretWorker | null>(null);
  useEffect(
    () => () => {
      runningRef.current?.abort();
      workerRef.current?.close();
      workerRef.current = null;
    },
    [],
  );

  function worker(): SecretWorker {
    workerRef.current ??= new SecretWorker();
    return workerRef.current;
  }

  function startRunning(): AbortSignal {
    runningRef.current = new AbortController();
    return runningRef.current.signal;
  }

  const fetchMetadata = useCallback(async () => {
    const hash = initialHashRef.current;
    if (!hash) {
      setState({ stage: "prompt" });
      return;
    }
    stripFragmentFromLocation();

    // Split before checking: an owner link cut off inside its deletion token is
    // still an owner link.
    const delimiterIndex = hash.indexOf("!");
    const shareSecret = delimiterIndex >= 0 ? hash.slice(0, delimiterIndex) : hash;
    const deletionToken = delimiterIndex >= 0 ? hash.slice(delimiterIndex + 1) : "";
    const owner = Boolean(deletionToken);
    if (!isShareFragment(hash)) {
      setState({ stage: "error", ...DAMAGED, owner });
      return;
    }

    try {
      const baseKeySet = await KeySet.fromShareSecret(shareSecret);
      const encoded = baseKeySet.getEncoded();
      const serverMeta = await getSecretMetadata(encoded.publicID, encoded.metadataToken);
      let clientMeta: SecretMeta;
      try {
        clientMeta = await baseKeySet.decryptMeta(serverMeta.encrypted_meta);
      } catch (err) {
        // The library opens only metadata of the shape this version knows
        // (FORMAT.md section 4); a secret from a later version is refused
        // here, before a password is asked for or anything is used up.
        if (err instanceof UnknownPasswordKdfError) {
          setState({ stage: "error", ...NEWER_VERSION, owner });
          return;
        }
        if (err instanceof Error && err.message.startsWith("invalid metadata envelope")) {
          setState({ stage: "error", ...UNKNOWN_FORMAT, owner });
          return;
        }
        throw err;
      }

      setState({
        stage: "confirm",
        identity: {
          baseKeySet,
          deletionToken,
          shareSecret,
          // The public ID always comes from the share secret; blob access may
          // be password-derived.
          session: new RetrievalSession(encoded.publicID, deletionToken || undefined),
        },
        meta: { serverMeta, clientMeta },
      });
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 404) {
          setState({ stage: "error", ...notFound(owner) });
        } else if (err.status === 403) {
          setState({ stage: "error", ...DAMAGED, owner });
        } else {
          setState(failed(err.message, owner));
        }
      } else {
        setState(failed("An unexpected error occurred.", owner));
      }
    }
  }, []);

  useEffect(() => {
    fetchMetadata();
  }, [fetchMetadata]);

  // A share link opened while this page is showing, from the address bar or
  // by the prompt, only changes the fragment, which doesn't reload the page.
  // Reload so the new share starts from scratch, with nothing of the
  // previous one left on screen or in memory.
  useEffect(() => {
    function handleHashChange() {
      if (window.location.hash.length > 1) window.location.reload();
    }
    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  /** Returns a message for the password field, or null once the share has been revealed. */
  async function handleReveal(password?: string): Promise<string | null> {
    if (state.stage !== "confirm") return null;
    const { identity, meta } = state;

    setRevealing(true);
    const signal = startRunning();
    try {
      const blobToken = await worker().unlock(
        identity.shareSecret,
        meta.clientMeta.password_protected
          ? { password: password ?? "", kdf: meta.clientMeta.password_kdf }
          : undefined,
      );
      await reveal(identity, blobToken, meta.clientMeta, signal);
      return null;
    } catch (err) {
      if (signal.aborted) return null;
      // Only a rejected blob token means a wrong password. Once the server
      // accepted it the password was right, whatever fails afterwards.
      if (meta.clientMeta.password_protected && err instanceof BlobTokenRejectedError) {
        if (err.attemptsLeft === 0) {
          setState({
            stage: "error",
            title: "The secret was deleted",
            message:
              "Too many wrong passwords were tried, so the server deleted it. Ask the sender to share it again.",
            owner: Boolean(identity.deletionToken),
          });
          return null;
        }
        return wrongPassword(err.attemptsLeft);
      }
      handleRevealError(err, identity);
      return null;
    } finally {
      setRevealing(false);
    }
  }

  async function reveal(
    identity: ShareIdentity,
    blobToken: string,
    clientMeta: SecretMeta,
    signal: AbortSignal,
  ) {
    const session = await identity.session.open(blobToken, signal);
    setSessionExpiresAt(session.expires_at);
    const help = reading(identity, session.session_token, signal);

    let bundle: BundleContents;
    let textBlob: Blob | undefined;
    try {
      // Text and files share one storage format, so both start the same way.
      bundle = await worker().open(session.blob_size, help);
      if (clientMeta.type === "text") {
        [{ blob: textBlob }] = await worker().decryptFiles([0], undefined, help);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        identity.session.end();
        throw new RetrievalSessionExpiredError(session.burn_after_read);
      }
      throw err;
    } finally {
      setRetrying(false);
    }

    if (textBlob !== undefined) {
      const { text, complete } = await textToShow(textBlob);
      setState({
        stage: "decrypted",
        identity,
        text,
        whole: complete ? undefined : textBlob,
        burnAfterRead: session.burn_after_read,
      });
      return;
    }

    setDecryptedFiles(new Map());
    arrivedPartsRef.current.clear();
    setSavedFiles(new Set());
    setState({
      stage: "bundle-ready",
      identity,
      bundle,
      sessionToken: session.session_token,
      blobSize: session.blob_size,
      burnAfterRead: session.burn_after_read,
    });
  }

  /** What the worker needs to read the content: ranges, through this session. */
  function reading(identity: ShareIdentity, sessionToken: string, signal: AbortSignal) {
    const { publicID } = identity.baseKeySet.getEncoded();
    return {
      signal,
      fetchRange: async (start: number, end: number) => {
        const range = await retrieveSecretRange(publicID, sessionToken, start, end, {
          signal,
          onSessionExpiry: setSessionExpiresAt,
          onRetry: () => setRetrying(true),
        });
        setRetrying(false);
        return range;
      },
    };
  }

  /**
   * Transient failures leave the page as it is so the reader can retry with
   * the session already started; only definite answers end on an error page.
   */
  function handleRevealError(err: unknown, identity: ShareIdentity) {
    const owner = Boolean(identity.deletionToken);
    if (err instanceof BlobTokenRejectedError) {
      setState({
        stage: "error",
        title: "This link can't open the secret",
        message: "It doesn't fit the secret it points to. Ask the sender to send it again.",
        owner,
      });
      return;
    }
    if (err instanceof RetrievalSessionExpiredError) {
      if (err.burnAfterRead) {
        // A new session would only get 404: the share was consumed.
        setState({
          stage: "error",
          title: "The download window closed",
          message:
            "This one-time secret was opened, and the time to download it has passed. It can't be opened again.",
          owner,
        });
      } else {
        toast.error("The download window has expired. Please try again.");
      }
      return;
    }
    if (!(err instanceof ApiError)) {
      setState(failed("An unexpected error occurred.", owner));
      return;
    }
    if (err.status === 404) {
      // It went away between showing it and opening it.
      setState({ stage: "error", ...notFound(owner) });
    } else if (err.status === 429) {
      toast.error("Too many attempts. Please wait a minute and try again.");
    } else if (err.status === 0) {
      toast.error(err.message);
    } else if (isTransientStatus(err.status)) {
      toast.error("The server could not complete the request. Please try again.");
    } else {
      setState(failed(err.message, owner));
    }
  }

  async function handleDelete(identity: ShareIdentity) {
    if (!identity.deletionToken) return;

    setDeleting(true);
    try {
      const encoded = identity.baseKeySet.getEncoded();
      await deleteSecret(encoded.publicID, encoded.metadataToken, identity.deletionToken);
      setState({ stage: "deleted" });
      toast.success("Secret deleted");
    } catch (err) {
      // Gone already, opened, deleted elsewhere or expired: say so as the
      // link itself would, not with the server's words.
      if (err instanceof ApiError && err.status === 404) {
        setState({ stage: "error", ...notFound(true) });
        return;
      }
      toast.error(err instanceof ApiError ? err.message : "Failed to delete the secret.");
    } finally {
      setDeleting(false);
    }
  }

  /**
   * Downloads every file not saved yet, all in one pass, and saves them one
   * after another. Once every file was saved, saves them all again.
   */
  async function downloadAll() {
    if (state.stage !== "bundle-ready") return;
    const { bundle } = state;
    const unsaved = bundle.files.filter((file) => !savedFiles.has(file.index));
    const wanted = unsaved.length > 0 ? unsaved : bundle.files;
    await download({ kind: "all" }, wanted, "Failed to download files.");
  }

  /** Downloads one file and saves it; one already decrypted is saved again from memory. */
  async function downloadFile(index: number) {
    if (state.stage !== "bundle-ready") return;
    const file = state.bundle.files[index];
    await download(
      { kind: "file", index },
      [file],
      `Failed to download ${displayName(file.name)}.`,
    );
  }

  /**
   * Decrypts those of these files that aren't in memory yet, then saves them
   * all. Large ones go straight to the disk instead, where the browser can.
   */
  async function download(what: Downloading, wanted: readonly BundleEntry[], failure: string) {
    if (state.stage !== "bundle-ready") return;
    const { identity, bundle, sessionToken, blobSize, burnAfterRead } = state;
    // Already decrypted (for example a browser blocked some of the saves):
    // just hand the blobs to the browser again.
    const missing = wanted.filter((file) => !decryptedFiles.has(file.index));
    const blobs = new Map(decryptedFiles);
    const saveArrived = () => saveDecrypted(wanted, blobs);
    if (missing.length === 0) {
      await saveArrived();
      return;
    }

    const totalBytes = missing.reduce((sum, file) => sum + file.size, 0);
    const signal = startRunning();
    const { fetchRange } = reading(identity, sessionToken, signal);
    const help: AbortableHelp = {
      signal,
      // Only a file picked out of several is read by itself. Everything, and
      // the rest of it after a failure, need not tell where a file begins.
      fetchRange:
        what.kind === "file" && bundle.files.length > 1
          ? fetchRange
          : inBlocks(fetchRange, blobSize),
    };
    let diskFiles: Map<number, DiskFile> | null = null;
    setDownloading(what);
    try {
      diskFiles = await chooseDiskFiles(missing.filter(isLargeFile));
      if (!diskFiles) return;
      signal.throwIfAborted();

      let doneBytes = 0;
      const showProgress = (bytes: number) =>
        setProgress(downloadProgress(doneBytes + bytes, totalBytes));
      showProgress(0);
      for (const batch of downloadBatches(missing)) {
        const [first] = batch;
        const diskFile = diskFiles.get(first.index);
        if (diskFile) {
          await writeToDisk(first, diskFile, { ...help, onProgress: showProgress });
          diskFiles.delete(first.index);
          noteSaved(batch);
        } else if (isLargeFile(first)) {
          blobs.set(first.index, await readInPieces(first, { ...help, onProgress: showProgress }));
        } else {
          const decrypted = await worker().decryptFiles(
            batch.map((file) => file.index),
            what.kind === "all" ? DOWNLOAD_ALL_BUNDLE_COALESCED_PLAINTEXT_BYTES : undefined,
            { ...help, onProgress: showProgress },
          );
          for (const { entry, blob } of decrypted) blobs.set(entry.index, blob);
        }
        doneBytes += batch.reduce((sum, file) => sum + file.size, 0);
        setDecryptedFiles(new Map(blobs));
        signal.throwIfAborted();
      }
      await saveArrived();
    } catch (err) {
      if (signal.aborted) {
        toast.info("Download cancelled.");
        return;
      }
      // What arrived before the failure isn't lost with it.
      await saveArrived();
      downloadFailed(err, failure, burnAfterRead);
    } finally {
      setDownloading(null);
      setProgress(null);
      setRetrying(false);
      // Those still here were never finished.
      for (const diskFile of diskFiles?.values() ?? []) void diskFile.discard();
    }
  }

  /** Reads a file from an offset on, a request at a time, and hands over each piece. */
  async function readPieces(
    file: BundleEntry,
    from: number,
    help: AbortableHelp,
    take: (piece: Uint8Array<ArrayBuffer>) => void | Promise<void>,
  ) {
    const { onProgress, ...reading } = help;
    for (let offset = from; offset < file.size; ) {
      onProgress?.(offset);
      const length = Math.min(MAX_BUNDLE_COALESCED_PLAINTEXT_BYTES, file.size - offset);
      await take(await worker().readFile(file.index, offset, length, reading));
      help.signal?.throwIfAborted();
      offset += length;
    }
    onProgress?.(file.size);
  }

  async function writeToDisk(file: BundleEntry, diskFile: DiskFile, help: AbortableHelp) {
    await readPieces(file, 0, help, (piece) => diskFile.write(piece));
    await diskFile.finish();
  }

  /**
   * Collects a large file in memory where it can't go to the disk. Each piece
   * becomes a Blob at once, which browsers may keep outside the page's memory,
   * and stays when a later one fails: the next try goes on from there.
   */
  async function readInPieces(file: BundleEntry, help: AbortableHelp): Promise<Blob> {
    const parts = arrivedPartsRef.current.get(file.index) ?? [];
    arrivedPartsRef.current.set(file.index, parts);
    const arrived = parts.reduce((sum, part) => sum + part.size, 0);
    await readPieces(file, arrived, help, (piece) => {
      parts.push(new Blob([piece]));
    });
    arrivedPartsRef.current.delete(file.index);
    return new Blob(parts, { type: "application/octet-stream" });
  }

  /** Saves those of these files that are in memory, one after another. */
  async function saveDecrypted(files: readonly BundleEntry[], blobs: ReadonlyMap<number, Blob>) {
    const here = files.filter((file) => blobs.has(file.index));
    if (here.length === 0) return;
    await saveFilesSequentially(
      here.map((file) => ({ name: downloadName(file.name), blob: blobs.get(file.index)! })),
    );
    noteSaved(here);
  }

  function noteSaved(files: readonly BundleEntry[]) {
    setSavedFiles((saved) => new Set([...saved, ...files.map((file) => file.index)]));
  }

  function downloadFailed(err: unknown, message: string, burnAfterRead: boolean) {
    if (err instanceof ApiError && err.status === 403) {
      // The server ended the session, whatever the countdown still says.
      setSessionExpiresAt(new Date().toISOString());
      toast.error(windowClosedMessage(burnAfterRead));
    } else {
      toast.error(err instanceof ApiError ? err.message : message);
    }
  }

  switch (state.stage) {
    case "prompt":
      // /c is the short address the sender's code panel names.
      return <LinkPrompt initialMode={window.location.pathname === "/c" ? "code" : "choose"} />;
    case "loading":
      return <RetrieveLoading />;
    case "error":
      return <RetrieveError title={state.title} message={state.message} owner={state.owner} />;
    case "deleted":
      return <ShareDeleted />;
    case "confirm":
      return (
        <ShareDetails
          serverMeta={state.meta.serverMeta}
          clientMeta={state.meta.clientMeta}
          revealing={revealing}
          deleting={deleting}
          canDelete={Boolean(state.identity.deletionToken)}
          onReveal={handleReveal}
          onDelete={() => handleDelete(state.identity)}
        />
      );
    case "decrypted":
      return (
        <TextResult
          text={state.text}
          whole={state.whole}
          burnAfterRead={state.burnAfterRead}
          // Revealing a one-time secret already deleted it from the server.
          canDelete={Boolean(state.identity.deletionToken) && !state.burnAfterRead}
          deleting={deleting}
          onDelete={() => handleDelete(state.identity)}
        />
      );
    case "bundle-ready":
      return (
        <BundleDownload
          files={state.bundle.files}
          totalSize={state.bundle.totalSize}
          sessionExpiresAt={sessionExpiresAt}
          burnAfterRead={state.burnAfterRead}
          downloading={downloading}
          progress={progress}
          retrying={retrying}
          decryptedFiles={decryptedFiles}
          savedFiles={savedFiles}
          canDelete={Boolean(state.identity.deletionToken) && !state.burnAfterRead}
          deleting={deleting}
          onDownloadAll={downloadAll}
          onDownloadFile={downloadFile}
          onCancel={() => runningRef.current?.abort()}
          onDelete={() => handleDelete(state.identity)}
        />
      );
  }
}
