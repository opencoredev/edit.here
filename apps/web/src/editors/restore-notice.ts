import type { RestoredDocument } from "@edit-here/core";
import { useEffect, useRef } from "react";
import type { EditorCommonProps } from "./types";

/**
 * What to tell the person about a project the editor reopened: null when every edit came back,
 * else which part didn't. `restored` is null when none of the stored edits could be read.
 */
export function restoreNotice(restored: RestoredDocument<unknown> | null): string | null {
  if (restored === null)
    return "This project's edits couldn't be restored, so it opened without them.";
  if (restored.lost === 0) return null;
  return restored.lost === 1
    ? "One edit in this project couldn't be restored."
    : `${restored.lost} edits in this project couldn't be restored.`;
}

/** Shows `notice` once, when the editor first mounts with it. */
export function useRestoreNotice(
  notice: string | null,
  onStatus: EditorCommonProps["onStatus"],
): void {
  const shown = useRef(false);
  useEffect(() => {
    if (notice === null || shown.current) return;
    shown.current = true;
    onStatus(notice, "error");
  }, [notice, onStatus]);
}
