import { describe, expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { send, waitFor as waitForEffect } from "@xstate/effect";
import { createActor, SimulatedClock, waitFor } from "xstate";
import {
  editorMachine,
  makeEditorActor,
  runDetectFileEffect,
  TOAST_DURATION_MS,
} from "../src/index";

const png = { name: "shot.png", type: "image/png", size: 1200 };
const mp4 = { name: "clip.mp4", type: "video/mp4", size: 4000 };
const pdf = { name: "doc.pdf", type: "application/pdf", size: 4000 };
const txt = { name: "notes.txt", type: "text/plain", size: 10 };

function start() {
  const clock = new SimulatedClock();
  const actor = createActor(editorMachine, { clock }).start();
  return { actor, clock };
}

describe("runDetectFileEffect", () => {
  it("folds Effect failures into a result value", async () => {
    await expect(runDetectFileEffect(png)).resolves.toEqual({
      kind: "supported",
      mediaKind: "image",
    });
    const result = await runDetectFileEffect(txt);
    expect(result.kind).toBe("unsupported");
  });
});

describe("editorMachine", () => {
  it("starts idle with a closed sheet and no toast", () => {
    const { actor } = start();
    const snap = actor.getSnapshot();
    expect(snap.value).toBe("idle");
    expect(snap.context.session).toBeNull();
    expect(snap.context.keybindsOpen).toBe(false);
    expect(snap.context.toast).toBeNull();
    actor.stop();
  });

  it("opens a supported file into an editing session", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    expect(actor.getSnapshot().value).toBe("detecting");
    const snap = await waitFor(actor, (s) => s.matches("editing"));
    expect(snap.context.session).toEqual({
      id: "a",
      name: "shot.png",
      mimeType: "image/png",
      size: 1200,
      kind: "image",
    });
    expect(snap.context.pending).toBeNull();
    actor.stop();
  });

  it("enters error for an unsupported first file and recovers", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: txt });
    const errored = await waitFor(actor, (s) => s.matches("error"));
    expect(errored.context.error).toContain("notes.txt");
    actor.send({ type: "error.dismiss" });
    expect(actor.getSnapshot().value).toBe("idle");
    expect(actor.getSnapshot().context.error).toBeNull();

    actor.send({ type: "file.open", id: "b", file: txt });
    await waitFor(actor, (s) => s.matches("error"));
    actor.send({ type: "file.open", id: "c", file: mp4 });
    const editing = await waitFor(actor, (s) => s.matches("editing"));
    expect(editing.context.session?.kind).toBe("video");
    expect(editing.context.error).toBeNull();
    actor.stop();
  });

  it("rejects a PDF as an unsupported file", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: pdf });
    const errored = await waitFor(actor, (s) => s.matches("error"));
    expect(errored.context.error).toContain("doc.pdf");
    expect(errored.context.session).toBeNull();
    actor.stop();
  });

  it("keeps the current session and shows an error toast for an unsupported replacement", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "file.open", id: "b", file: txt });
    const snap = await waitFor(actor, (s) => s.matches("editing") && s.context.toast !== null);
    expect(snap.context.session?.id).toBe("a");
    expect(snap.context.toast?.tone).toBe("error");
    actor.stop();
  });

  it("replaces the session when a new supported file is dropped while editing", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "file.open", id: "b", file: mp4 });
    const snap = await waitFor(actor, (s) => s.matches("editing") && s.context.session?.id === "b");
    expect(snap.context.session?.kind).toBe("video");
    actor.stop();
  });

  it("uses the latest file when several are opened during detection", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    actor.send({ type: "file.open", id: "b", file: mp4 });
    const snap = await waitFor(actor, (s) => s.matches("editing"));
    expect(snap.context.session?.id).toBe("b");
    actor.stop();
  });

  it("runs export through exporting and back with a toast", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "export.start", label: "Encoding MP4" });
    expect(actor.getSnapshot().value).toBe("exporting");
    expect(actor.getSnapshot().context.exportLabel).toBe("Encoding MP4");
    actor.send({ type: "export.done", message: "Saved shot.png" });
    let snap = actor.getSnapshot();
    expect(snap.value).toBe("editing");
    expect(snap.context.exportLabel).toBeNull();
    expect(snap.context.toast).toMatchObject({ message: "Saved shot.png", tone: "success" });

    actor.send({ type: "export.start" });
    expect(actor.getSnapshot().context.exportLabel).toBe("Exporting…");
    actor.send({ type: "export.failed", message: "Encoder crashed" });
    snap = actor.getSnapshot();
    expect(snap.value).toBe("editing");
    expect(snap.context.toast).toMatchObject({ message: "Encoder crashed", tone: "error" });
    actor.stop();
  });

  it("cancels an export back to editing without a toast, and ignores its late result", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "export.start", label: "Export PNG" });
    expect(actor.getSnapshot().context.exportKind).toBe("export");
    actor.send({ type: "export.cancel" });
    let snap = actor.getSnapshot();
    expect(snap.value).toBe("editing");
    expect(snap.context.exportLabel).toBeNull();
    expect(snap.context.exportKind).toBeNull();
    expect(snap.context.session?.id).toBe("a");
    expect(snap.context.toast).toBeNull();

    actor.send({ type: "export.done", message: "Saved shot.png" });
    actor.send({ type: "export.failed", message: "Encoder crashed" });
    snap = actor.getSnapshot();
    expect(snap.value).toBe("editing");
    expect(snap.context.toast).toBeNull();

    actor.send({ type: "export.start" });
    expect(actor.getSnapshot().value).toBe("exporting");
    actor.send({ type: "export.done", message: "Saved shot.png" });
    expect(actor.getSnapshot().context.toast).toMatchObject({ message: "Saved shot.png" });
    actor.stop();
  });

  it("runs a copy as a job that ends quietly or cancels", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "export.start", label: "Copying…", kind: "copy" });
    expect(actor.getSnapshot().value).toBe("exporting");
    expect(actor.getSnapshot().context.exportKind).toBe("copy");
    actor.send({ type: "export.start", label: "Export PNG" });
    expect(actor.getSnapshot().context.exportKind).toBe("copy");
    actor.send({ type: "export.end" });
    let snap = actor.getSnapshot();
    expect(snap.value).toBe("editing");
    expect(snap.context.exportKind).toBeNull();
    expect(snap.context.toast).toBeNull();

    actor.send({ type: "export.start", kind: "copy" });
    actor.send({ type: "export.cancel" });
    snap = actor.getSnapshot();
    expect(snap.value).toBe("editing");
    expect(snap.context.toast).toBeNull();
    actor.send({ type: "export.cancel" });
    actor.send({ type: "export.end" });
    expect(actor.getSnapshot().value).toBe("editing");
    actor.stop();
  });

  it("ignores export events outside their states", () => {
    const { actor } = start();
    actor.send({ type: "export.start" });
    expect(actor.getSnapshot().value).toBe("idle");
    actor.send({ type: "export.done", message: "x" });
    expect(actor.getSnapshot().context.toast).toBeNull();
    actor.stop();
  });

  it("closes a session back to idle", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "keybinds.open" });
    actor.send({ type: "session.close" });
    const snap = actor.getSnapshot();
    expect(snap.value).toBe("idle");
    expect(snap.context.session).toBeNull();
    expect(snap.context.keybindsOpen).toBe(false);
    actor.stop();
  });

  it("fails a session back to Home with the editor's message", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "session.fail", id: "a", message: "shot.png couldn't be opened." });
    const snap = actor.getSnapshot();
    expect(snap.value).toBe("error");
    expect(snap.context.session).toBeNull();
    expect(snap.context.error).toBe("shot.png couldn't be opened.");
    actor.send({ type: "file.open", id: "b", file: mp4 });
    await waitFor(actor, (s) => s.matches("editing"));
    expect(actor.getSnapshot().context.error).toBeNull();
    actor.stop();
  });

  it("names the file that failed to decode, so Home can offer to remove it", async () => {
    const { actor } = start();
    expect(actor.getSnapshot().context.failedId).toBeNull();
    actor.send({ type: "file.open", id: "a", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "session.fail", id: "a", message: "shot.png couldn't be opened." });
    expect(actor.getSnapshot().context.failedId).toBe("a");
    actor.send({ type: "error.dismiss" });
    expect(actor.getSnapshot().context.failedId).toBeNull();

    actor.send({ type: "file.open", id: "b", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "session.fail", id: "b", message: "shot.png couldn't be opened." });
    expect(actor.getSnapshot().context.failedId).toBe("b");
    actor.send({ type: "file.open", id: "c", file: mp4 });
    expect(actor.getSnapshot().context.failedId).toBeNull();
    await waitFor(actor, (s) => s.matches("editing"));
    expect(actor.getSnapshot().context.failedId).toBeNull();
    actor.stop();
  });

  it("names no failed file when the error shown is about another file", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "file.open", id: "b", file: txt });
    actor.send({ type: "session.fail", id: "a", message: "shot.png couldn't be opened." });
    expect(actor.getSnapshot().context.failedId).toBe("a");
    const errored = await waitFor(actor, (s) => s.matches("error"));
    expect(errored.context.error).toContain("notes.txt");
    expect(errored.context.failedId).toBeNull();

    actor.send({ type: "file.open", id: "c", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "file.open", id: "d", file: mp4 });
    actor.send({ type: "session.fail", id: "c", message: "shot.png couldn't be opened." });
    const opened = await waitFor(actor, (s) => s.matches("editing"));
    expect(opened.context.error).toBeNull();
    expect(opened.context.failedId).toBeNull();
    actor.stop();
  });

  it("drops a session that fails while another file is being read", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "file.open", id: "b", file: txt });
    actor.send({ type: "session.fail", id: "a", message: "shot.png couldn't be opened." });
    expect(actor.getSnapshot().context.session).toBeNull();
    const errored = await waitFor(actor, (s) => s.matches("error"));
    expect(errored.context.session).toBeNull();
    expect(errored.context.error).toContain("notes.txt");
    actor.stop();
  });

  it("ignores a failure from a session that is no longer open", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "session.fail", id: "old", message: "x" });
    expect(actor.getSnapshot().value).toBe("editing");
    expect(actor.getSnapshot().context.session?.id).toBe("a");
    actor.stop();
  });

  it("keeps a sticky toast until it is dismissed", () => {
    const { actor, clock } = start();
    actor.send({ type: "toast.show", message: "Storage is full.", tone: "error", sticky: true });
    clock.increment(TOAST_DURATION_MS * 3);
    const toast = actor.getSnapshot().context.toast;
    expect(toast?.message).toBe("Storage is full.");
    actor.send({ type: "toast.dismiss", id: toast?.id ?? -1 });
    expect(actor.getSnapshot().context.toast).toBeNull();
    actor.stop();
  });

  it("keeps a toast with an action until it is dismissed", () => {
    const { actor, clock } = start();
    const run = vi.fn<() => boolean>(() => true);
    actor.send({
      type: "toast.show",
      message: "Couldn't copy.",
      tone: "error",
      action: { label: "Download PNG", run },
    });
    clock.increment(TOAST_DURATION_MS * 3);
    expect(actor.getSnapshot().context.toast?.action).toEqual({ label: "Download PNG", run });
    actor.stop();
  });

  it("drops a toast's action with the file it acts on", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    const action = { label: "Download PNG", run: vi.fn<() => boolean>(() => true) };
    actor.send({ type: "toast.show", message: "Couldn't copy.", tone: "error", action });
    actor.send({ type: "session.close" });
    expect(actor.getSnapshot().context.toast).toBeNull();
    actor.send({ type: "toast.show", message: "Saved.", tone: "info", sticky: true });
    actor.send({ type: "file.open", id: "b", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    expect(actor.getSnapshot().context.toast?.message).toBe("Saved.");
    actor.stop();
  });

  it("keeps a held toast up beside the toasts that follow it", () => {
    const { actor, clock } = start();
    const review = { label: "Review", run: vi.fn<() => boolean>(() => true) };
    actor.send({
      type: "toast.show",
      message: "Check it.",
      tone: "error",
      action: review,
      hold: true,
    });
    expect(actor.getSnapshot().context.toast).toBeNull();
    actor.send({ type: "toast.show", message: "Layer failed.", tone: "error" });
    actor.send({ type: "toast.show", message: "Storage is full.", tone: "error", sticky: true });
    const download = { label: "Download PNG", run: vi.fn<() => boolean>(() => true) };
    actor.send({ type: "toast.show", message: "Couldn't copy.", tone: "error", action: download });
    clock.increment(TOAST_DURATION_MS * 3);
    const { toast, heldToast } = actor.getSnapshot().context;
    expect(toast).toMatchObject({ message: "Couldn't copy.", action: download });
    expect(heldToast).toMatchObject({ message: "Check it.", action: review });
    actor.stop();
  });

  it("lets a held toast go once it is dismissed, and only then", () => {
    const { actor } = start();
    actor.send({ type: "toast.show", message: "Check it.", tone: "error", hold: true });
    actor.send({ type: "toast.show", message: "Storage is full.", tone: "error", sticky: true });
    actor.send({ type: "toast.dismiss", id: actor.getSnapshot().context.toast?.id ?? -1 });
    const held = actor.getSnapshot().context.heldToast;
    expect(held?.message).toBe("Check it.");
    actor.send({ type: "toast.show", message: "Saved.", tone: "info", sticky: true });
    actor.send({ type: "toast.dismiss", id: held?.id ?? -1 });
    expect(actor.getSnapshot().context.heldToast).toBeNull();
    expect(actor.getSnapshot().context.toast?.message).toBe("Saved.");
    actor.stop();
  });

  it("drops a held toast with the file it is about", async () => {
    const { actor } = start();
    actor.send({ type: "file.open", id: "a", file: png });
    await waitFor(actor, (s) => s.matches("editing"));
    actor.send({ type: "toast.show", message: "Check it.", tone: "error", hold: true });
    actor.send({ type: "toast.show", message: "Saved.", tone: "info", sticky: true });
    actor.send({ type: "session.close" });
    expect(actor.getSnapshot().context.heldToast).toBeNull();
    expect(actor.getSnapshot().context.toast?.message).toBe("Saved.");
    actor.stop();
  });

  it("opens, toggles and closes the keybinds sheet in any state", () => {
    const { actor } = start();
    actor.send({ type: "keybinds.toggle" });
    expect(actor.getSnapshot().context.keybindsOpen).toBe(true);
    actor.send({ type: "keybinds.toggle" });
    expect(actor.getSnapshot().context.keybindsOpen).toBe(false);
    actor.send({ type: "keybinds.open" });
    actor.send({ type: "keybinds.close" });
    expect(actor.getSnapshot().context.keybindsOpen).toBe(false);
    actor.stop();
  });

  it("auto-dismisses toasts and keeps a newer toast alive", () => {
    const { actor, clock } = start();
    actor.send({ type: "toast.show", message: "one", tone: "info" });
    expect(actor.getSnapshot().context.toast?.message).toBe("one");
    clock.increment(TOAST_DURATION_MS - 100);
    actor.send({ type: "toast.show", message: "two", tone: "success" });
    clock.increment(200);
    expect(actor.getSnapshot().context.toast?.message).toBe("two");
    clock.increment(TOAST_DURATION_MS);
    expect(actor.getSnapshot().context.toast).toBeNull();
    actor.stop();
  });

  it("dismisses a toast only by its own id", () => {
    const { actor } = start();
    actor.send({ type: "toast.show", message: "one", tone: "info" });
    const id = actor.getSnapshot().context.toast?.id ?? -1;
    actor.send({ type: "toast.dismiss", id: id + 1 });
    expect(actor.getSnapshot().context.toast).not.toBeNull();
    actor.send({ type: "toast.dismiss", id });
    expect(actor.getSnapshot().context.toast).toBeNull();
    actor.stop();
  });

  it.effect("runs inside an Effect scope through @xstate/effect", () =>
    Effect.gen(function* () {
      const actor = yield* makeEditorActor;
      yield* send(actor, { type: "file.open", id: "fx", file: mp4 });
      const snap = yield* waitForEffect(actor, (s) => s.matches("editing"), {
        timeout: "2 seconds",
      });
      expect(snap.context.session?.kind).toBe("video");
    }),
  );
});
