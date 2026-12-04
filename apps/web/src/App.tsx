import {
  FILE_INPUT_ACCEPT,
  matchKeybind,
  type ColorMode,
  type MediaKind,
  type ToastJobAction,
  type ToastTone,
} from "@edit-here/core";
import { domAnimation, LazyMotion } from "motion/react";
import {
  lazy,
  Suspense,
  type ComponentType,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DropOverlay, type DropIntent } from "./components/DropOverlay";
import { FlagsRoot } from "./components/FlagsRoot";
import { DropzoneHome } from "./components/DropzoneHome";
import { EditorErrorBoundary } from "./components/EditorErrorBoundary";
import { KeybindsDialog } from "./components/KeybindsDialog";
import { GraphicalProvider, theme, Tooltip } from "./components/graphical/index";
import { ShellHeader } from "./components/ShellHeader";
import { StarPromptHost } from "./components/StarPromptHost";
import { ToastBar } from "./components/ToastBar";
import {
  TryOtherFormatError,
  type EditorCommonProps,
  type EditorToolbarActions,
  type PersistSnapshot,
} from "./editors/types";
import {
  reportError,
  trackEvent,
  type OpenSource,
  type StarPromptPlacement,
} from "./lib/analytics";
import { canStoreBlobs } from "./lib/blob-storage-probe";
import { detectPlatform, isEditableTarget } from "./lib/platform";
import { useEditorActor } from "./lib/use-editor-actor";
import { loadRemainingFonts } from "./lib/fonts";
import { useIdle } from "./lib/when-idle";
import { randomId } from "./lib/new-id";
import {
  dismissStarPrompt,
  isDismissedValue,
  recordVisit,
  STAR_PROMPT_KEY,
} from "./lib/star-prompt";
import { exportDoneMessage } from "./lib/export-message";
import { PendingOpens, readyOpen, resolveExportFormat, settleCopy } from "./lib/telemetry";
import { sourceThumbnail } from "./lib/thumbnail";
import {
  clearActivePointer,
  clearAllWorkspaces,
  deleteWorkspaceById,
  listRecentWorkspaces,
  loadWorkspaceById,
  openActiveWorkspace,
  saveWorkspace,
  saveWorkspaceThumbnail,
  setActivePointer,
  type ActiveWorkspace,
  type RecentWorkspace,
  type RestoredWorkspace,
  type UnreadableReason,
  type UnsavedReason,
} from "./lib/workspace-store";

const COLOR_MODE_KEY = "edit-here:color-mode";

/** Said on Home when the project a reload should reopen can't be. */
function unreadableMessage(name: string | null, reason: UnreadableReason): string {
  const project = name === null ? "Your last project" : `"${name}"`;
  switch (reason) {
    case "damaged":
      return `${project} couldn't be reopened because its saved data is damaged.`;
    case "file-missing":
      return `${project} couldn't be reopened because its file is missing from this browser's storage.`;
    case "unsupported":
      return `${project} couldn't be reopened because edit.here no longer opens this kind of file.`;
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

const UNSAVED_MESSAGES: Readonly<Record<UnsavedReason, { message: string; tone: ToastTone }>> = {
  full: {
    message:
      "Browser storage is full, so your latest changes aren't saved here. Export to keep your work.",
    tone: "error",
  },
  unavailable: {
    message:
      "This browser isn't letting edit.here save right now, so your latest changes aren't saved here. Export to keep your work.",
    tone: "error",
  },
  "too-large": {
    message:
      "This file is too big to save in the browser, so a reload will close it. Export to keep your work.",
    tone: "info",
  },
};

/** How long a Copy main button reads "Copied". */
const COPIED_MS = 1500;
/** How long a close or open waits for a copy already handed to the clipboard. */
const HANDOFF_WAIT_MS = 2000;

function readStoredColorMode(): ColorMode {
  try {
    return localStorage.getItem(COLOR_MODE_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

// Sample generators pull in mediabunny, so they load on first use.
const loadSampleGenerators = () => import("./lib/sample-generators");
const SAMPLE_FACTORIES: Record<
  MediaKind,
  (generators: Awaited<ReturnType<typeof loadSampleGenerators>>) => Promise<File>
> = {
  image: (generators) => generators.createSampleImageFile(),
  video: (generators) => generators.createSampleVideoFile(),
};

// Each editor is its own chunk so a visitor only downloads the one they open.
const EDITORS: Record<MediaKind, ComponentType<EditorCommonProps>> = {
  image: lazy(() =>
    import("./editors/image/ImageEditor").then((m) => ({ default: m.ImageEditor })),
  ),
  video: lazy(() =>
    import("./editors/video/VideoEditor").then((m) => ({ default: m.VideoEditor })),
  ),
};

function EditorLoading() {
  return (
    <div className="flex flex-1 items-center justify-center text-sm text-ink-muted" role="status">
      Loading editor…
    </div>
  );
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message !== "" ? error.message : fallback;
}

function EditorSlot(props: EditorCommonProps) {
  const Editor = EDITORS[props.meta.kind];
  return <Editor {...props} />;
}

/** Actions are tagged with the session that registered them so a stale editor can't leak in. */
type RegisteredActions = { readonly sessionId: string; readonly actions: EditorToolbarActions };

/** Saved editor state handed to the session it was saved for. */
type Restore = {
  readonly sessionId: string;
  readonly state: unknown;
  readonly extraFiles: ReadonlyMap<string, File>;
};

/**
 * Startup: `checking` reads the saved workspace, `restoring` reopens it, then `ready`. The home
 * page waits until `ready`, so a reload with work saved goes straight back to the editor.
 */
type Boot = "checking" | "restoring" | "ready";

/**
 * A running export or copy. `afterEnd` is a close or open of a file that waits for a copy whose
 * PNG already went to the clipboard; `afterEndTimer` lets it go ahead if the copy never reports.
 */
type Job = {
  readonly controller: AbortController;
  handedOff: boolean;
  afterEnd: (() => void) | null;
  afterEndTimer: ReturnType<typeof setTimeout> | null;
};

/** Runs the close or open that waited for `job`, once. */
function releaseAfterEnd(job: Job): void {
  if (job.afterEndTimer !== null) clearTimeout(job.afterEndTimer);
  job.afterEndTimer = null;
  const change = job.afterEnd;
  job.afterEnd = null;
  change?.();
}

export function App() {
  const [colorMode, setColorMode] = useState<ColorMode>(readStoredColorMode);
  const [platform] = useState(detectPlatform);
  const { snapshot, send } = useEditorActor();
  const {
    session,
    pending: detectingFile,
    toast,
    heldToast,
    keybindsOpen,
    error,
    failedId,
  } = snapshot.context;
  const exporting = snapshot.matches("exporting");
  const { exportKind } = snapshot.context;
  const detecting = snapshot.matches("detecting");

  const [files, setFiles] = useState<ReadonlyMap<string, File>>(() => new Map());
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [registered, setRegistered] = useState<RegisteredActions | null>(null);
  const [loadingSample, setLoadingSample] = useState<MediaKind | null>(null);
  const [dragDepth, setDragDepth] = useState(0);
  const [boot, setBoot] = useState<Boot>("checking");
  const [restore, setRestore] = useState<Restore | null>(null);
  const [recents, setRecents] = useState<readonly RecentWorkspace[]>([]);
  const [copied, setCopied] = useState(false);
  const idle = useIdle();
  /** Files to add to a session once its editor is ready (the rest of a multi-file drop). */
  const pendingAppend = useRef<{
    readonly sessionId: string;
    readonly files: readonly File[];
  } | null>(null);

  const sessionFile = session === null ? undefined : files.get(session.id);
  const actions: EditorToolbarActions = useMemo(
    () => (registered !== null && registered.sessionId === session?.id ? registered.actions : {}),
    [registered, session?.id],
  );

  useEffect(() => {
    if (idle) loadRemainingFonts();
  }, [idle]);

  // --- color mode -------------------------------------------------------------------------
  useEffect(() => {
    const root = document.documentElement;
    root.dataset["theme"] = colorMode;
    root.classList.toggle("dark", colorMode === "dark");
    root.classList.toggle("light", colorMode === "light");
    try {
      localStorage.setItem(COLOR_MODE_KEY, colorMode);
    } catch {
      // Storage can be blocked (private mode); the toggle still works for this visit.
    }
  }, [colorMode]);

  const toggleColorMode = useCallback(
    () => setColorMode((mode) => (mode === "dark" ? "light" : "dark")),
    [],
  );

  // --- star prompt ------------------------------------------------------------------------
  // recordVisit counts a session once, so StrictMode running this initializer twice is safe.
  const [starEligible, setStarEligible] = useState(recordVisit);
  // Mounted for the whole session once eligible, so dismissing still plays its exit animation.
  const [starMounted] = useState(starEligible);

  const dismissStar = useCallback(() => {
    setStarEligible(false);
    dismissStarPrompt();
  }, []);

  // The pill keeps its buttons through the exit animation; count one answer per page.
  const starAnswered = useRef(false);
  const answerStar = useCallback(
    (event: "star_prompt_clicked" | "star_prompt_dismissed", placement: StarPromptPlacement) => {
      if (!starAnswered.current) {
        starAnswered.current = true;
        trackEvent(event, { placement });
      }
      dismissStar();
    },
    [dismissStar],
  );

  // Starred, dismissed, or cleared in another tab: hide it here too.
  useEffect(() => {
    if (!starEligible) return;
    const onStorage = (event: StorageEvent) => {
      if (
        event.key === null ||
        (event.key === STAR_PROMPT_KEY &&
          (event.newValue === null || isDismissedValue(event.newValue)))
      ) {
        setStarEligible(false);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [starEligible]);

  // --- files --------------------------------------------------------------------------------
  const sessionIdRef = useRef<string | undefined>(undefined);
  // Each open makes a new session object, so it tells two opens of one saved project apart.
  const sessionRef = useRef<typeof session>(null);
  useLayoutEffect(() => {
    sessionIdRef.current = session?.id;
    sessionRef.current = session;
  });
  /** Bumped by every open, so a sample still loading knows it was overtaken. */
  const sampleTicket = useRef(0);

  /** How each pending open started, by session id; read once its editor has loaded the file. */
  const pendingOpens = useRef(new PendingOpens());

  /** The running export or copy. Aborting it cancels the job; a later result is dropped. */
  const jobRef = useRef<Job | null>(null);
  /** The running copy's PNG reached the clipboard, which can't take it back. */
  const [handedOff, setHandedOff] = useState(false);
  const startJob = useCallback((): Job => {
    const job: Job = {
      controller: new AbortController(),
      handedOff: false,
      afterEnd: null,
      afterEndTimer: null,
    };
    jobRef.current = job;
    setHandedOff(false);
    return job;
  }, []);
  /** Ends the running job, if any, and goes back to editing without a word. */
  const dropJob = useCallback(() => {
    const job = jobRef.current;
    if (job === null) return;
    jobRef.current = null;
    job.controller.abort(new DOMException("The export was cancelled.", "AbortError"));
    send({ type: "export.cancel" });
  }, [send]);
  /** The person's cancel, refused once a copy was handed to the clipboard. */
  const cancelJob = useCallback((): boolean => {
    if (jobRef.current === null || jobRef.current.handedOff) return false;
    dropJob();
    return true;
  }, [dropJob]);
  /**
   * Closes or replaces the open file once the running job lets go: at once, cancelling the job,
   * unless it is a copy whose PNG already went to the clipboard. The clipboard can't give that
   * back, so the change waits until the copy lands or fails, and the PNG never lands after its
   * file is gone. A later change replaces one still waiting. A write the browser never settles
   * holds the file for at most HANDOFF_WAIT_MS.
   */
  const afterJob = useCallback(
    (change: () => void) => {
      const job = jobRef.current;
      if (job === null || !job.handedOff) {
        dropJob();
        change();
        return;
      }
      job.afterEnd = change;
      job.afterEndTimer ??= setTimeout(() => {
        if (jobRef.current === job) dropJob();
        releaseAfterEnd(job);
      }, HANDOFF_WAIT_MS);
    },
    [dropJob],
  );

  const openFile = useCallback(
    (file: File, id: string = randomId(), source: OpenSource = "file"): string => {
      // A file opened over a running export replaces it; the machine takes no open while exporting.
      afterJob(() => {
        sampleTicket.current += 1;
        setLoadingSample(null);
        pendingOpens.current.begin({ id, source, openId: sessionIdRef.current });
        // Keep the open file (it stays mounted while the new one is detected) and the new one.
        setFiles((previous) => {
          const next = new Map<string, File>();
          const openId = sessionIdRef.current;
          const openFileValue = openId === undefined ? undefined : previous.get(openId);
          if (openId !== undefined && openFileValue !== undefined) next.set(openId, openFileValue);
          next.set(id, file);
          return next;
        });
        send({ type: "file.open", id, file });
      });
      return id;
    },
    [afterJob, send],
  );

  /** Opens the first file; the editor then adds the others it accepts (more pictures). */
  const openFiles = useCallback(
    (list: readonly File[]) => {
      const [first, ...rest] = list;
      if (first === undefined) return;
      const id = openFile(first);
      pendingAppend.current = rest.length === 0 ? null : { sessionId: id, files: rest };
    },
    [openFile],
  );

  const chooseFile = useCallback(() => fileInputRef.current?.click(), []);

  const openSample = useCallback(
    async function open(kind: MediaKind, retried = false) {
      const ticket = ++sampleTicket.current;
      const overtaken = () => sampleTicket.current !== ticket;
      setLoadingSample(kind);
      try {
        const generators = await loadSampleGenerators().catch(() => null);
        if (overtaken()) return;
        if (generators === null) {
          // Online and still failing: this tab's chunk is likely gone after a deploy, and only a
          // fresh page has the new one.
          send(
            retried && navigator.onLine
              ? {
                  type: "toast.show",
                  message:
                    "The sample still couldn't load. Reload edit.here to get the latest version.",
                  tone: "error",
                  action: {
                    label: "Reload",
                    run: () => {
                      window.location.reload();
                      return true;
                    },
                  },
                }
              : {
                  type: "toast.show",
                  message: "The sample couldn't load. Check your connection and try again.",
                  tone: "error",
                  action: {
                    label: "Try again",
                    run: () => {
                      void open(kind, true);
                      return true;
                    },
                  },
                },
          );
          return;
        }
        const file = await SAMPLE_FACTORIES[kind](generators);
        if (overtaken()) return;
        openFile(file, randomId(), "sample");
      } catch (cause) {
        if (overtaken()) return;
        send({
          type: "toast.show",
          message: errorMessage(cause, "Could not create the sample."),
          tone: "error",
        });
      } finally {
        if (!overtaken()) setLoadingSample(null);
      }
    },
    [openFile, send],
  );

  const handleDroppedFiles = useCallback(
    (dropped: readonly File[], intent: DropIntent) => {
      setDragDepth(0);
      if (dropped.length === 0) return;
      if (intent === "append" && actions.appendFiles !== undefined) {
        actions.appendFiles(dropped);
        return;
      }
      openFiles(dropped);
    },
    [actions, openFiles],
  );

  // --- saved projects -------------------------------------------------------------------------
  /** Reopens a saved project with its edits and extra files. */
  const reopen = useCallback(
    (record: RestoredWorkspace, source: "recent" | "restore") => {
      pendingAppend.current = null;
      // The store's own File objects: saving them again skips their bytes (workspace-store).
      const extraFiles = new Map(record.extraFiles.map((extra) => [extra.id, extra.blob]));
      setRestore({ sessionId: record.id, state: record.state, extraFiles });
      openFile(record.file, record.id, source);
      // Projects saved before thumbnails existed get one now.
      if (record.thumbnail === null) {
        saveWorkspaceThumbnail(record.id, sourceThumbnail(record.file, record.meta.kind));
      }
    },
    [openFile],
  );

  // One read per page load: StrictMode runs this effect twice, and the first read already cleans
  // up a project whose file is missing, so a second read would find nothing to report.
  const bootRead = useRef<Promise<ActiveWorkspace> | null>(null);
  const bootHandled = useRef(false);
  useEffect(() => {
    let cancelled = false;
    bootRead.current ??= openActiveWorkspace();
    void bootRead.current.then((active) => {
      if (cancelled || bootHandled.current) return;
      bootHandled.current = true;
      if (active.kind === "restored") {
        setBoot("restoring");
        reopen(active.workspace, "restore");
        return;
      }
      setBoot("ready");
      if (active.kind === "unreadable") {
        send({
          type: "toast.show",
          message: unreadableMessage(active.name, active.reason),
          tone: "error",
          sticky: true,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [reopen, send]);

  const openRecent = useCallback(
    async (id: string) => {
      const record = await loadWorkspaceById(id);
      if (record === null) {
        send({ type: "toast.show", message: "That project could not be opened.", tone: "error" });
        void listRecentWorkspaces().then(setRecents);
        return;
      }
      void setActivePointer(id);
      reopen(record, "recent");
    },
    [reopen, send],
  );

  const deleteRecent = useCallback((id: string) => {
    setRecents((list) => list.filter((entry) => entry.id !== id));
    void deleteWorkspaceById(id).then(() => listRecentWorkspaces().then(setRecents));
  }, []);

  const clearRecents = useCallback(() => {
    setRecents([]);
    void clearAllWorkspaces().then(() => listRecentWorkspaces().then(setRecents));
  }, []);

  useEffect(() => {
    if (boot !== "restoring") return;
    if (session !== null) {
      // oxlint-disable-next-line react/set-state-in-effect -- startup ends once the editor opens
      setBoot("ready");
    } else if (error !== null) {
      // The saved file no longer opens; start from the home page next time.
      void clearActivePointer();
      setBoot("ready");
    }
  }, [boot, session, error]);

  // One editor_opened per open, once the editor has decoded the file: a file that fails
  // detection or decoding (a corrupt PNG) never counts.
  useEffect(() => {
    const opened = readyOpen({ session, registered, pending: pendingOpens.current });
    if (opened !== null) trackEvent("editor_opened", opened);
  }, [registered, session]);

  // Opens that are neither on screen nor being detected failed or were replaced: forget them.
  const openSessionId = session?.id;
  const pendingId = detectingFile?.id;
  useEffect(() => {
    pendingOpens.current.retain([openSessionId, pendingId]);
  }, [openSessionId, pendingId]);

  // --- editor callbacks -------------------------------------------------------------------
  const sessionId = session?.id;
  // An editor speaks only for its own file: a late report from a closed one is dropped, and its
  // action runs only while that file is still open. It runs as a job, so Escape or closing the
  // file cancels it; while another job runs it doesn't start and its toast stays.
  const onStatus = useCallback(
    (message: string, tone: ToastTone = "info", action?: ToastJobAction, hold?: boolean) => {
      if (session === null || sessionRef.current !== session) return;
      send({
        type: "toast.show",
        message,
        tone,
        ...(hold === true ? { hold } : {}),
        ...(action === undefined
          ? {}
          : {
              action: {
                label: action.label,
                run: () => {
                  if (sessionRef.current !== session) return true;
                  if (jobRef.current !== null) return false;
                  const job = startJob();
                  send({ type: "export.start", label: action.label });
                  const end = () => {
                    if (jobRef.current !== job) return;
                    jobRef.current = null;
                    send({ type: "export.end" });
                  };
                  action.run(job.controller.signal).then(end, end);
                  return true;
                },
              },
            }),
      });
    },
    [send, session, startJob],
  );

  // A file that fails to decode is not an open; Home says why.
  const onMediaError = useCallback(
    (message: string) => {
      if (sessionId === undefined || sessionIdRef.current !== sessionId) return;
      pendingOpens.current.fail(sessionId);
      send({ type: "session.fail", id: sessionId, message });
      // A reload shouldn't reopen a file that can't be opened.
      void clearActivePointer();
    },
    [send, sessionId],
  );

  const onRegisterActions = useCallback(
    (next: EditorToolbarActions) => {
      if (sessionId !== undefined) setRegistered({ sessionId, actions: next });
    },
    [sessionId],
  );

  // A newly opened file is saved straight away, with a thumbnail of it, so even an unedited
  // file survives a reload and shows on Home. A restored one is already saved.
  const restoredId = restore?.sessionId;
  const firstSaved = useRef(new Set<string>());
  const warnedNoStorage = useRef(false);
  /** Sessions already told that their file isn't being saved. */
  const warnedUnsaved = useRef(new Set<string>());
  const warnUnsaved = useCallback(
    (id: string) => (reason: UnsavedReason) => {
      const warn = () => {
        if (warnedUnsaved.current.has(id) || sessionIdRef.current !== id) return;
        warnedUnsaved.current.add(id);
        const { message, tone } = UNSAVED_MESSAGES[reason];
        send({ type: "toast.show", message, tone, sticky: tone === "error" });
      };
      // A browser that can't store files at all already hears so once, below.
      if (reason === "unavailable") {
        void canStoreBlobs().then((stores) => {
          if (stores) warn();
        });
      } else warn();
    },
    [send],
  );
  useEffect(() => {
    if (session === null || sessionFile === undefined || session.id === restoredId) return;
    if (firstSaved.current.has(session.id)) return;
    firstSaved.current.add(session.id);
    // Safari Private Browsing can't store files, so the save below fails quietly. Say so once.
    void canStoreBlobs().then((stores) => {
      if (stores || warnedNoStorage.current) return;
      warnedNoStorage.current = true;
      send({
        type: "toast.show",
        message:
          "This browser won't keep your work here, so a reload closes it. Export to keep it.",
        tone: "info",
      });
    });
    void saveWorkspace(
      {
        id: session.id,
        meta: session,
        file: sessionFile,
        fileName: sessionFile.name,
        fileType: sessionFile.type,
        state: null,
        extraFiles: [],
        updatedAt: Date.now(),
        thumbnail: sourceThumbnail(sessionFile, session.kind),
      },
      { activate: true, onUnsaved: warnUnsaved(session.id) },
    );
  }, [session, sessionFile, restoredId, send, warnUnsaved]);

  const onPersistState = useCallback(
    ({ state, extraFiles, thumbnail }: PersistSnapshot) => {
      if (session === null || sessionFile === undefined) return;
      void saveWorkspace(
        {
          id: session.id,
          meta: session,
          file: sessionFile,
          fileName: sessionFile.name,
          fileType: sessionFile.type,
          state,
          extraFiles: [...(extraFiles ?? new Map<string, File>())].map(([id, extra]) => ({
            id,
            name: extra.name,
            type: extra.type,
            blob: extra,
          })),
          updatedAt: Date.now(),
          ...(thumbnail === undefined ? {} : { thumbnail }),
        },
        // The last save of an editor that just closed (Home, another file) still lands in its
        // project, but doesn't make it the one a reload reopens.
        {
          activate: sessionIdRef.current === session.id,
          onUnsaved: warnUnsaved(session.id),
        },
      );
    },
    [session, sessionFile, warnUnsaved],
  );

  const onSaveThumbnail = useCallback(
    (thumbnail: Promise<string | null>) => {
      if (session !== null) saveWorkspaceThumbnail(session.id, thumbnail);
    },
    [session],
  );

  // The rest of a multi-file drop or paste goes to the new editor once it can take files.
  useEffect(() => {
    const pending = pendingAppend.current;
    if (pending === null || pending.sessionId !== sessionId) return;
    const { appendFiles, canAppend } = actions;
    if (appendFiles === undefined) return;
    pendingAppend.current = null;
    const accepted = canAppend === undefined ? pending.files : pending.files.filter(canAppend);
    if (accepted.length > 0) appendFiles(accepted);
  }, [actions, sessionId]);

  // The error toast's "Export <format>" runs after later renders, so it reads the newest one.
  const runExportRef = useRef<((format?: string) => Promise<void>) | null>(null);
  const runExport = useCallback(
    async (format?: string) => {
      const exportFile = actions.exportFile;
      if (
        exportFile === undefined ||
        actions.busy === true ||
        session === null ||
        !snapshot.matches("editing")
      )
        return;
      const { kind } = session;
      // The format asked for ("png", "mp4"), never anything from the file; a success reports the
      // format the editor says it wrote instead.
      const reportedFormat = resolveExportFormat(format, actions.exportFormats);
      const formatLabel =
        format === undefined
          ? undefined
          : actions.exportFormats?.options.find((option) => option.id === format)?.label;
      const label = formatLabel === undefined ? actions.exportLabel : `Export ${formatLabel}`;
      const job = startJob();
      const { signal } = job.controller;
      send(label === undefined ? { type: "export.start" } : { type: "export.start", label });
      try {
        const exported = await exportFile(format, signal);
        if (signal.aborted) return;
        send({ type: "export.done", message: exportDoneMessage(exported) });
        const writtenFormat = resolveExportFormat(exported.format, undefined);
        if (writtenFormat !== undefined) {
          trackEvent("export_completed", { kind, format: writtenFormat });
        }
      } catch (cause) {
        if (signal.aborted) return;
        const message = errorMessage(cause, "Export failed.");
        const other =
          cause instanceof TryOtherFormatError
            ? actions.exportFormats?.options.find((option) => option.id === cause.format)
            : undefined;
        send(
          other === undefined
            ? { type: "export.failed", message }
            : {
                type: "export.failed",
                message,
                action: {
                  label: `Export ${other.label}`,
                  run: () => {
                    if (sessionRef.current === session) void runExportRef.current?.(other.id);
                    return true;
                  },
                },
              },
        );
        if (reportedFormat !== undefined)
          trackEvent("export_failed", { kind, format: reportedFormat });
        reportError(cause, { source: "export" });
      } finally {
        if (jobRef.current === job) jobRef.current = null;
      }
    },
    [actions, send, session, snapshot, startJob],
  );
  useLayoutEffect(() => {
    runExportRef.current = runExport;
  });

  /** `announce` toasts the copy, for a menu item that closes before it can say "Copied". */
  const runCopy = useCallback(
    (announce = false) => {
      const copy = actions.copy;
      if (copy === undefined || actions.busy === true || !snapshot.matches("editing")) return;
      const kind = session?.kind;
      const job = startJob();
      send({ type: "export.start", kind: "copy", label: actions.copyLabel ?? "Copying…" });
      /** False when the copy was cancelled, so its result is dropped. */
      const end = (): boolean => {
        if (jobRef.current !== job) return false;
        jobRef.current = null;
        send({ type: "export.end" });
        return true;
      };
      const result = copy(job.controller.signal, () => {
        if (jobRef.current !== job) return;
        job.handedOff = true;
        setHandedOff(true);
      });
      if (!(result instanceof Promise)) {
        end();
        return;
      }
      // A close or open that waited for this copy goes ahead once it is reported.
      settleCopy(result, {
        onCopied: () => {
          if (end()) {
            if (job.afterEnd === null) setCopied(true);
            if (announce) {
              send({ type: "toast.show", message: "Copied to the clipboard.", tone: "success" });
            }
            if (kind !== undefined) trackEvent("image_copied", { kind });
          }
          releaseAfterEnd(job);
        },
        // The editor reports its own copy errors.
        onFailed: () => {
          if (end()) setCopied(false);
          releaseAfterEnd(job);
        },
      });
    },
    [actions, send, session?.kind, snapshot, startJob],
  );

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const closeFile = useCallback(() => {
    afterJob(() => {
      pendingAppend.current = null;
      setCopied(false);
      send({ type: "session.close" });
      // Home stays home after a reload; the project stays in the recent list.
      void clearActivePointer();
    });
  }, [afterJob, send]);

  // Escape cancels a running export or copy before the editor sees the key. An open dialog or
  // menu closes first.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("[role=dialog], [role=alertdialog], [role=menu]")) return;
      if (!cancelJob()) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cancelJob]);

  // --- global keyboard, paste and drag ------------------------------------------------------
  // Listeners read the latest values through a ref so they subscribe once.
  const listenerState = {
    actions,
    sheetOpen: keybindsOpen,
    kind: session?.kind ?? null,
    exportNow: runExport,
    copyNow: runCopy,
  };
  const latest = useRef(listenerState);
  useLayoutEffect(() => {
    latest.current = listenerState;
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || isEditableTarget(event.target)) return;
      const { actions: current, sheetOpen, kind, exportNow, copyNow } = latest.current;
      const action = matchKeybind(event, kind);
      switch (action) {
        case "global.help":
          event.preventDefault();
          send({ type: "keybinds.toggle" });
          return;
        case "global.escape":
          // The dialog closes itself on Escape; editors handle deselection.
          return;
        case "global.undo":
        case "global.redo": {
          const step = action === "global.undo" ? current.undo : current.redo;
          if (sheetOpen || step === undefined) return;
          event.preventDefault();
          step();
          return;
        }
        case "global.export":
          if (sheetOpen || current.exportFile === undefined) return;
          event.preventDefault();
          void exportNow();
          return;
        case "global.copy": {
          // Leave normal text copying alone.
          const selection = window.getSelection();
          if (
            sheetOpen ||
            current.copy === undefined ||
            (selection !== null && !selection.isCollapsed)
          )
            return;
          event.preventDefault();
          copyNow();
          return;
        }
        default:
          // Media-scoped actions belong to the open editor, which listens with matchKeybind too.
          return;
      }
    };

    const onPaste = (event: ClipboardEvent) => {
      if (isEditableTarget(event.target)) return;
      const pasted = Array.from(event.clipboardData?.files ?? []);
      if (pasted.length === 0) return;
      event.preventDefault();
      // Pasting another screenshot into an open image adds it to the canvas. Anything else
      // opens in place of the current file.
      const { appendFiles, canAppend } = latest.current.actions;
      if (appendFiles !== undefined && canAppend !== undefined && pasted.every(canAppend)) {
        appendFiles(pasted);
        return;
      }
      openFiles(pasted);
    };

    /** Drag handlers act only on drags that carry files. */
    const withFiles = (handle: (event: DragEvent) => void) => (event: DragEvent) => {
      if (event.dataTransfer?.types.includes("Files") === true) handle(event);
    };
    const onDragEnter = withFiles((event) => {
      event.preventDefault();
      setDragDepth((depth) => depth + 1);
    });
    const onDragOver = withFiles((event) => event.preventDefault());
    const onDragLeave = withFiles(() => setDragDepth((depth) => Math.max(0, depth - 1)));
    const onDrop = withFiles((event) => {
      event.preventDefault();
      setDragDepth(0);
      openFiles(Array.from(event.dataTransfer?.files ?? []));
    });

    const listeners = new AbortController();
    const { signal } = listeners;
    window.addEventListener("keydown", onKeyDown, { signal });
    window.addEventListener("paste", onPaste, { signal });
    window.addEventListener("dragenter", onDragEnter, { signal });
    window.addEventListener("dragover", onDragOver, { signal });
    window.addEventListener("dragleave", onDragLeave, { signal });
    window.addEventListener("drop", onDrop, { signal });
    return () => listeners.abort();
  }, [openFiles, send]);

  const restoring = session !== null && restore !== null && restore.sessionId === session.id;
  const showHome = boot === "ready" && (session === null || sessionFile === undefined);

  // Home lists what is saved each time it shows, after any save the closed editor queued.
  useEffect(() => {
    if (!showHome) return;
    let cancelled = false;
    void listRecentWorkspaces().then((list) => {
      if (!cancelled) setRecents(list);
    });
    return () => {
      cancelled = true;
    };
  }, [showHome]);

  return (
    // Buttons and the toast use Motion's `m` components. Their features are passed in here, not
    // loaded later, so they animate from the first frame exactly as `motion` components would;
    // `m` keeps drag and layout code (which only the editors use) off Home.
    <LazyMotion features={domAnimation}>
      <FlagsRoot>
        <GraphicalProvider document={theme} colorMode={colorMode}>
          <Tooltip.Provider delay={350}>
            <div className="app-root" data-state={String(snapshot.value)}>
              <ShellHeader
                meta={session}
                actions={actions}
                exporting={exporting}
                exportKind={exportKind}
                onCancel={handedOff ? undefined : cancelJob}
                copied={copied}
                colorMode={colorMode}
                platform={platform}
                onToggleColorMode={toggleColorMode}
                onOpenFile={chooseFile}
                onShowKeybinds={() => send({ type: "keybinds.open" })}
                onCloseFile={closeFile}
                onCopy={() => runCopy()}
                onCopyFromMenu={() => runCopy(true)}
                onExport={(format) => void runExport(format)}
                onOpenGitHub={dismissStar}
              />

              {starMounted ? (
                <StarPromptHost
                  active={starEligible && boot === "ready"}
                  kind={session?.kind ?? null}
                  onShown={(placement) => trackEvent("star_prompt_shown", { placement })}
                  onStar={(placement) => answerStar("star_prompt_clicked", placement)}
                  onDismiss={(placement) => answerStar("star_prompt_dismissed", placement)}
                />
              ) : null}

              <main className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto">
                {session !== null && sessionFile !== undefined ? (
                  <div className="flex min-h-0 flex-1 flex-col">
                    <EditorErrorBoundary key={session.id} onClose={closeFile}>
                      <Suspense fallback={<EditorLoading />}>
                        <EditorSlot
                          file={sessionFile}
                          meta={session}
                          onStatus={onStatus}
                          onRegisterActions={onRegisterActions}
                          onReplaceFile={openFile}
                          colorMode={colorMode}
                          onPersistState={onPersistState}
                          onSaveThumbnail={onSaveThumbnail}
                          onMediaError={onMediaError}
                          {...(restoring
                            ? { initialState: restore.state, initialExtraFiles: restore.extraFiles }
                            : {})}
                        />
                      </Suspense>
                    </EditorErrorBoundary>
                  </div>
                ) : boot !== "ready" ? (
                  // Reading the saved workspace takes a moment; an empty canvas avoids flashing home.
                  <div className="flex-1" aria-busy="true" />
                ) : (
                  <DropzoneHome
                    platform={platform}
                    opening={detecting}
                    dragging={dragDepth > 0}
                    loadingSample={loadingSample}
                    error={error}
                    recents={recents}
                    onChooseFile={chooseFile}
                    onSample={(kind) => void openSample(kind)}
                    onOpenRecent={(id) => void openRecent(id)}
                    onDeleteRecent={deleteRecent}
                    onClearRecents={clearRecents}
                    onDismissError={() => send({ type: "error.dismiss" })}
                    onRemoveFailed={
                      failedId !== null && recents.some((recent) => recent.id === failedId)
                        ? () => {
                            deleteRecent(failedId);
                            send({ type: "error.dismiss" });
                          }
                        : null
                    }
                  />
                )}
              </main>

              <KeybindsDialog
                open={keybindsOpen}
                activeKind={session?.kind ?? null}
                platform={platform}
                onOpenChange={(open) => send({ type: open ? "keybinds.open" : "keybinds.close" })}
              />
              <ToastBar
                held={heldToast}
                toast={toast}
                onDismiss={(id) => send({ type: "toast.dismiss", id })}
              />
              <DropOverlay
                visible={dragDepth > 0}
                hasSession={session !== null}
                canAppend={actions.appendFiles !== undefined}
                appendLabel={actions.appendLabel ?? "Add to file"}
                appendDetail={actions.appendDetail ?? "Keep editing this file"}
                onDropFiles={handleDroppedFiles}
              />
              <input
                ref={fileInputRef}
                type="file"
                accept={FILE_INPUT_ACCEPT}
                multiple
                className="hidden"
                tabIndex={-1}
                aria-hidden="true"
                onChange={(event) => {
                  const picked = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  openFiles(picked);
                }}
              />
            </div>
          </Tooltip.Provider>
        </GraphicalProvider>
      </FlagsRoot>
    </LazyMotion>
  );
}
