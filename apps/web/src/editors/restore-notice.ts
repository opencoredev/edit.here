import type { RestoredDocument, ToastJobAction } from "@edit-here/core";
import { useEffect, useRef } from "react";
import type { EditorCommonProps } from "./types";

/** What to tell the person about a reopened project, and whether redactions were among the losses. */
export type RestoreNotice = { readonly message: string; readonly redactionsLost: boolean };

const count = (n: number, one: string, many: string): string => (n === 1 ? one : `${n} ${many}`);

/**
 * What to tell the person about a project the editor reopened: null when every edit came back,
 * else which part didn't. A lost redaction is named, because the export would show what it
 * covered. `restored` is null when none of the stored edits could be read.
 */
export function restoreNotice(
  restored: Omit<RestoredDocument<unknown>, "state"> | null,
): RestoreNotice | null {
  if (restored === null) {
    return {
      message: "This project's edits couldn't be restored, so it opened without them.",
      redactionsLost: false,
    };
  }
  if (restored.lost === 0) return null;
  if (restored.lostRedactions === 0) {
    return {
      message: `${count(restored.lost, "One edit", "edits")} in this project couldn't be restored.`,
      redactionsLost: false,
    };
  }
  const { lostRedactions } = restored;
  const unknown = lostRedactions === "unknown";
  const others = restored.lost - (unknown ? 1 : lostRedactions);
  const lost =
    (unknown ? "Redactions" : count(lostRedactions, "One redaction", "redactions")) +
    (others === 0 ? "" : ` and ${count(others, "one other edit", "other edits")}`);
  return {
    message: `${lost} in this project couldn't be restored. Check the image before exporting.`,
    redactionsLost: true,
  };
}

/**
 * Shows `notice` once, when the editor first mounts with it. When redactions were lost, the toast
 * is held: it offers `review` and comes back after any toast that replaces it, until the person
 * acts on it or dismisses it.
 */
export function useRestoreNotice(
  notice: RestoreNotice | null,
  onStatus: EditorCommonProps["onStatus"],
  review?: ToastJobAction,
): void {
  const shown = useRef(false);
  useEffect(() => {
    if (notice === null || shown.current) return;
    shown.current = true;
    if (notice.redactionsLost) onStatus(notice.message, "error", review, true);
    else onStatus(notice.message, "error");
  }, [notice, onStatus, review]);
}
