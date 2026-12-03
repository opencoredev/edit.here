import type { ToastMessage } from "@edit-here/core";
import {
  AlertCircleIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import { Button } from "./graphical/index";
import { Icon } from "./Icon";
import { AnimatePresence, m, useIsPresent, useReducedMotion } from "motion/react";
import { useState, useSyncExternalStore } from "react";

const TONE_ICON = {
  info: InformationCircleIcon,
  success: CheckmarkCircle02Icon,
  error: AlertCircleIcon,
} as const;
const TONE_CLASS = { info: "text-brand", success: "text-ok", error: "text-danger" } as const;

/**
 * Below this height, counted in root font sizes so enlarged text counts too, two stacked toasts
 * don't fit between the header and a phone's bottom dock: at a 320 px wide phone each action
 * toast takes two rows, and the pair runs into the dock's style options. Short screens show the
 * newest toast, in smaller type, and a chip that names the rest and expands them. On the
 * shortest of them, a 480 × 270 landscape phone, one toast and the chip just fit above the dock.
 */
const SHORT_SCREEN_REM = 30;

function subscribeResize(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function isShortScreen(): boolean {
  const rootPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  return window.innerHeight < SHORT_SCREEN_REM * (rootPx > 0 ? rootPx : 16);
}

/**
 * Status toasts, top center under the header and the editor's tool bar (the editor publishes
 * that height as `--editor-chrome-top`). On phones the tools sit at the bottom, so they sit right
 * under the header. `held` keeps its own place above the single `toast` slot. The editor machine
 * owns their lifetime and auto-dismiss. The bar sits under Graphical's menus, popovers and
 * tooltips (`.ui-positioner`, z-index 40), so a held toast never covers an open menu.
 */
export function ToastBar({
  held,
  toast,
  onDismiss,
}: {
  held: ToastMessage | null;
  toast: ToastMessage | null;
  onDismiss: (id: number) => void;
}) {
  const short = useSyncExternalStore(subscribeResize, isShortScreen, () => false);
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const stack = [held, toast].filter((item) => item !== null);
  const newest = stack.reduce<ToastMessage | null>(
    (latest, item) => (latest === null || item.id > latest.id ? item : latest),
    null,
  );
  const waiting = stack.filter((item) => item !== newest);
  // Expanding holds only for the toasts it showed: a new toast collapses the stack again.
  const stackKey = stack.map((item) => item.id).join(" ");
  const collapsible = short && waiting.length > 0;
  const expanded = collapsible && expandedFor === stackKey;
  const first = waiting[0];
  return (
    <div
      aria-live="polite"
      aria-atomic="true"
      className={`pointer-events-none fixed inset-x-0 top-[calc(52px+var(--editor-chrome-top,8px))] z-35 flex flex-col items-center px-4 max-sm:top-14 max-sm:px-2.5 ${short ? "gap-1" : "gap-2"}`}
    >
      <AnimatePresence initial={false}>
        {stack.map((item) => (
          <Toast
            key={item.id}
            toast={item}
            hidden={collapsible && !expanded && item !== newest}
            compact={short}
            onDismiss={onDismiss}
          />
        ))}
      </AnimatePresence>
      {!collapsible || first === undefined ? null : (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpandedFor(expanded ? null : stackKey)}
          className="alloy-panel pointer-events-auto flex h-6 max-w-[min(560px,100%)] items-center gap-2 px-3 text-xs text-ink shadow-md hover:bg-n3 focus-visible:outline-2 focus-visible:outline-brand"
        >
          {expanded ? (
            "Show less"
          ) : (
            <>
              <Icon
                icon={TONE_ICON[first.tone]}
                className={`size-3.5 shrink-0 ${TONE_CLASS[first.tone]}`}
              />
              <span className="shrink-0 font-medium">{waiting.length} more:</span>
              <span className="min-w-0 truncate text-ink-muted">
                {waiting.map((item) => item.message).join(" ")}
              </span>
            </>
          )}
        </button>
      )}
    </div>
  );
}

function Toast({
  toast,
  hidden,
  compact,
  onDismiss,
}: {
  toast: ToastMessage;
  hidden: boolean;
  compact: boolean;
  onDismiss: (id: number) => void;
}) {
  const reduced = useReducedMotion();
  // A toast on its way out can't be pressed: its action may belong to a file that's gone.
  const present = useIsPresent();
  return (
    <m.div
      inert={!present}
      hidden={hidden}
      role={toast.tone === "error" ? "alert" : "status"}
      initial={reduced === true ? { opacity: 0 } : { opacity: 0, y: -8, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={reduced === true ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.98 }}
      transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
      style={{ transformOrigin: "top center" }}
      className={`alloy-panel pointer-events-auto flex max-w-[min(560px,100%)] flex-wrap items-center gap-x-3 gap-y-1.5 pr-2 pl-3.5 text-ink shadow-lg ${compact ? "py-1.5 text-xs" : "py-2.5 text-sm"}`}
    >
      {(() => {
        const glyph = TONE_ICON[toast.tone];
        return <Icon icon={glyph} className={`size-4 shrink-0 ${TONE_CLASS[toast.tone]}`} />;
      })()}
      {/* A toast with an action keeps its message at least 14rem wide: when the buttons don't fit
          beside that (a narrow phone), they wrap onto a row of their own instead of squeezing the
          message to a word per line. Wider toasts, landscape phones included, stay one row. */}
      <span className={toast.action === undefined ? "min-w-0 flex-1" : "min-w-0 flex-[1_1_14rem]"}>
        {toast.message}
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-3">
        {toast.action === undefined ? null : (
          <Button
            variant="secondary"
            className="h-7! shrink-0"
            onClick={() => {
              if (toast.action?.run() !== false) onDismiss(toast.id);
            }}
          >
            {toast.action.label}
          </Button>
        )}
        <button
          type="button"
          onClick={() => onDismiss(toast.id)}
          className="rounded-xs p-1 text-ink-muted hover:bg-n3 hover:text-ink focus-visible:outline-2 focus-visible:outline-brand"
          aria-label="Dismiss"
        >
          <Icon icon={Cancel01Icon} className="size-3.5" />
        </button>
      </div>
    </m.div>
  );
}
