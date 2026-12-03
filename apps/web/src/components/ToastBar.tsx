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

const TONE_ICON = {
  info: InformationCircleIcon,
  success: CheckmarkCircle02Icon,
  error: AlertCircleIcon,
} as const;
const TONE_CLASS = { info: "text-brand", success: "text-ok", error: "text-danger" } as const;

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
  return (
    <div
      aria-live="polite"
      aria-atomic="true"
      className="pointer-events-none fixed inset-x-0 top-[calc(52px+var(--editor-chrome-top,8px))] z-35 flex flex-col items-center gap-2 px-4 max-sm:top-14 max-sm:px-2.5"
    >
      <AnimatePresence initial={false}>
        {held === null ? null : <Toast key={held.id} toast={held} onDismiss={onDismiss} />}
        {toast === null ? null : <Toast key={toast.id} toast={toast} onDismiss={onDismiss} />}
      </AnimatePresence>
    </div>
  );
}

function Toast({ toast, onDismiss }: { toast: ToastMessage; onDismiss: (id: number) => void }) {
  const reduced = useReducedMotion();
  // A toast on its way out can't be pressed: its action may belong to a file that's gone.
  const present = useIsPresent();
  return (
    <m.div
      inert={!present}
      role={toast.tone === "error" ? "alert" : "status"}
      initial={reduced === true ? { opacity: 0 } : { opacity: 0, y: -8, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={reduced === true ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.98 }}
      transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
      style={{ transformOrigin: "top center" }}
      className="alloy-panel pointer-events-auto flex max-w-[min(560px,100%)] flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5 pr-2 pl-3.5 text-sm text-ink shadow-lg"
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
