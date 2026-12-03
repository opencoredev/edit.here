import { createEffectActor } from "@xstate/effect";
import { createAsyncLogic, setup, types } from "xstate";
import { unsupportedFileMessage } from "./errors";
import { detectMediaKindSync } from "./file-detect";
import type {
  FileLike,
  LoadedMediaMeta,
  MediaKind,
  ToastAction,
  ToastMessage,
  ToastTone,
} from "./types";

/** How long a toast stays visible before the machine dismisses it (ms). */
export const TOAST_DURATION_MS = 3200;

export type DetectFileResult =
  | { readonly kind: "supported"; readonly mediaKind: MediaKind }
  | { readonly kind: "unsupported"; readonly message: string };

/**
 * Detects the file's kind and folds an unsupported file into a result value, so the promise
 * never rejects for one. Detection is synchronous; it resolves on a microtask, without starting
 * an Effect runtime on Home.
 */
export function runDetectFileEffect(file: FileLike): Promise<DetectFileResult> {
  const mediaKind = detectMediaKindSync(file);
  return Promise.resolve(
    mediaKind === null
      ? {
          kind: "unsupported",
          message: unsupportedFileMessage(file.name, file.type),
        }
      : { kind: "supported", mediaKind },
  );
}

export const detectFileLogic = createAsyncLogic<DetectFileResult, FileLike>({
  run: ({ input }) => runDetectFileEffect(input),
});

export type PendingFile = { readonly id: string; readonly file: FileLike };

/** What the running job writes: a downloaded file, or a copy on the clipboard. */
export type ExportKind = "export" | "copy";

export type EditorContext = {
  /** The open document. Kept while detecting or exporting so the editor stays mounted. */
  readonly session: LoadedMediaMeta | null;
  readonly pending: PendingFile | null;
  readonly toast: ToastMessage | null;
  readonly toastSeq: number;
  readonly keybindsOpen: boolean;
  readonly error: string | null;
  /** The open whose file failed to decode, while `error` is about it; else null. */
  readonly failedId: string | null;
  readonly exportLabel: string | null;
  /** The running job's kind while exporting; else null. */
  readonly exportKind: ExportKind | null;
};

export const initialEditorContext: EditorContext = {
  session: null,
  pending: null,
  toast: null,
  toastSeq: 0,
  keybindsOpen: false,
  error: null,
  failedId: null,
  exportLabel: null,
  exportKind: null,
};

/** A toast's action acts on the file that was open, so it goes when that file does. */
function plainToast(toast: ToastMessage | null): ToastMessage | null {
  return toast?.action === undefined ? toast : null;
}

function endJob(context: EditorContext): EditorContext {
  return { ...context, exportLabel: null, exportKind: null };
}

function toMeta(pending: PendingFile, kind: MediaKind): LoadedMediaMeta {
  return {
    id: pending.id,
    name: pending.file.name,
    mimeType: pending.file.type,
    size: pending.file.size,
    kind,
  };
}

export const editorMachine = setup({
  schemas: {
    context: types<EditorContext>(),
    events: {
      "file.open": types<{ id: string; file: FileLike }>(),
      "session.close": types<{}>(),
      "session.fail": types<{ id: string; message: string }>(),
      "export.start": types<{ label?: string; kind?: ExportKind }>(),
      "export.done": types<{ message: string }>(),
      /** The job finished and the editor already said how (a copy toasts its own result). */
      "export.end": types<{}>(),
      /** The person stopped the job: back to editing with nothing written and nothing said. */
      "export.cancel": types<{}>(),
      /** `action` puts a way out on the error toast, such as exporting in another format. */
      "export.failed": types<{ message: string; action?: ToastAction }>(),
      /** A sticky toast, or one with an action, stays until dismissed or replaced. */
      "toast.show": types<{
        message: string;
        tone: ToastTone;
        sticky?: boolean;
        action?: ToastAction;
      }>(),
      "toast.dismiss": types<{ id: number }>(),
      "keybinds.open": types<{}>(),
      "keybinds.close": types<{}>(),
      "keybinds.toggle": types<{}>(),
      "error.dismiss": types<{}>(),
    },
  },
  actors: { detectFile: detectFileLogic },
}).createMachine({
  id: "editor",
  context: initialEditorContext,
  initial: "idle",
  on: {
    "toast.show": ({ context, event }, enq) => {
      const id = context.toastSeq + 1;
      enq.cancel("toast-timeout");
      if (event.sticky !== true && event.action === undefined) {
        enq.raise({ type: "toast.dismiss", id }, { delay: TOAST_DURATION_MS, id: "toast-timeout" });
      }
      const toast: ToastMessage = { id, message: event.message, tone: event.tone };
      return {
        context: {
          ...context,
          toastSeq: id,
          toast: event.action === undefined ? toast : { ...toast, action: event.action },
        },
      };
    },
    "toast.dismiss": ({ context, event }) => {
      if (context.toast === null || context.toast.id !== event.id) return;
      return { context: { ...context, toast: null } };
    },
    "keybinds.open": ({ context }) => ({ context: { ...context, keybindsOpen: true } }),
    "keybinds.close": ({ context }) => ({ context: { ...context, keybindsOpen: false } }),
    "keybinds.toggle": ({ context }) => ({
      context: { ...context, keybindsOpen: !context.keybindsOpen },
    }),
  },
  states: {
    idle: {
      on: {
        "file.open": ({ context, event }) => ({
          target: "detecting",
          context: {
            ...context,
            pending: { id: event.id, file: event.file },
            error: null,
            failedId: null,
          },
        }),
      },
    },
    detecting: {
      invoke: {
        src: "detectFile",
        input: ({ context }) => context.pending?.file ?? { name: "", type: "", size: 0 },
        onDone: ({ context, event }, enq) => {
          const pending = context.pending;
          const result = event.output;
          if (pending === null) return { target: context.session === null ? "idle" : "editing" };
          if (result.kind === "supported") {
            return {
              target: "editing",
              context: {
                ...context,
                session: toMeta(pending, result.mediaKind),
                pending: null,
                error: null,
                failedId: null,
                toast: plainToast(context.toast),
              },
            };
          }
          if (context.session !== null) {
            enq.raise({ type: "toast.show", message: result.message, tone: "error" });
            return { target: "editing", context: { ...context, pending: null } };
          }
          return {
            target: "error",
            context: { ...context, pending: null, error: result.message, failedId: null },
          };
        },
        onError: ({ context }) => {
          const message = `Could not read ${context.pending?.file.name ?? "the file"}.`;
          return context.session === null
            ? {
                target: "error",
                context: { ...context, pending: null, error: message, failedId: null },
              }
            : { target: "editing", context: { ...context, pending: null } };
        },
      },
      on: {
        "file.open": ({ context, event }) => ({
          target: "detecting",
          reenter: true,
          context: { ...context, pending: { id: event.id, file: event.file } },
        }),
        // The open file failed while another one is being read: drop it, keep reading the other.
        "session.fail": ({ context, event }) => {
          if (context.session?.id !== event.id) return;
          return {
            context: {
              ...context,
              session: null,
              keybindsOpen: false,
              error: event.message,
              failedId: event.id,
              toast: plainToast(context.toast),
            },
          };
        },
      },
    },
    editing: {
      on: {
        "file.open": ({ context, event }) => ({
          target: "detecting",
          context: { ...context, pending: { id: event.id, file: event.file } },
        }),
        "session.close": ({ context }) => ({
          target: "idle",
          context: {
            ...context,
            session: null,
            keybindsOpen: false,
            toast: plainToast(context.toast),
          },
        }),
        // The editor could not load the file: back to Home, which shows why.
        "session.fail": ({ context, event }) => {
          if (context.session?.id !== event.id) return;
          return {
            target: "error",
            context: {
              ...context,
              session: null,
              keybindsOpen: false,
              error: event.message,
              failedId: event.id,
              toast: plainToast(context.toast),
            },
          };
        },
        "export.start": ({ context, event }) => ({
          target: "exporting",
          context: {
            ...context,
            exportLabel: event.label ?? "Exporting…",
            exportKind: event.kind ?? "export",
          },
        }),
      },
    },
    exporting: {
      on: {
        "export.done": ({ context, event }, enq) => {
          enq.raise({ type: "toast.show", message: event.message, tone: "success" });
          return { target: "editing", context: endJob(context) };
        },
        "export.end": ({ context }) => ({ target: "editing", context: endJob(context) }),
        "export.cancel": ({ context }) => ({ target: "editing", context: endJob(context) }),
        "export.failed": ({ context, event }, enq) => {
          const { message, action } = event;
          enq.raise({
            type: "toast.show",
            message,
            tone: "error",
            ...(action === undefined ? {} : { action }),
          });
          return { target: "editing", context: endJob(context) };
        },
      },
    },
    error: {
      on: {
        "file.open": ({ context, event }) => ({
          target: "detecting",
          context: {
            ...context,
            pending: { id: event.id, file: event.file },
            error: null,
            failedId: null,
          },
        }),
        "error.dismiss": ({ context }) => ({
          target: "idle",
          context: { ...context, error: null, failedId: null },
        }),
      },
    },
  },
});

/**
 * Starts the editor machine inside an Effect scope through `@xstate/effect`. The actor stops
 * when the surrounding scope closes. The browser shell can instead use XState's `createActor`.
 */
export const makeEditorActor = /* @__PURE__ */ createEffectActor(editorMachine);
