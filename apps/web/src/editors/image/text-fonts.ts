/**
 * Counts how many times a face of the canvas text font has finished loading. Text drawn before
 * that used a fallback font, so every canvas holding its glyphs (the stage's cached composition,
 * its work canvas, what the display shows) and every measured text footprint is stale once the
 * count moves. Faces of other families (JetBrains Mono, which only UI text uses) leave it alone.
 */
import { TEXT_FONT_FACES } from "./export-protocol";

const TEXT_FAMILIES: ReadonlySet<string> = new Set(TEXT_FONT_FACES.map((face) => face.family));

let generation = 0;
const listeners = new Set<() => void>();
let settled = false;
let ready: Promise<void> = Promise.resolve();

if (typeof document !== "undefined") {
  document.fonts.addEventListener("loadingdone", (event) => {
    // `FontFace.family` may come back quoted, as CSS wrote it.
    const families = event.fontfaces.map((face) => face.family.replace(/^["']|["']$/g, ""));
    if (!families.some((family) => TEXT_FAMILIES.has(family))) return;
    generation += 1;
    for (const listener of listeners) listener();
  });
  // A size and weight of the canvas text font, for `document.fonts` checks and loads.
  ready = document.fonts.load(`600 16px "${TEXT_FONT_FACES[0].family}"`).then(
    () => undefined,
    () => undefined,
  );
  void ready.then(() => {
    settled = true;
    for (const listener of listeners) listener();
  });
}

/** The current count; a `useSyncExternalStore` snapshot. */
export function textFontGeneration(): number {
  return generation;
}

/** Resolves once the canvas text font has loaded or failed to. */
export function textFontReady(): Promise<void> {
  return ready;
}

/**
 * Whether the canvas text font has loaded or failed to; a `useSyncExternalStore` snapshot.
 * Text placement measures in that font, so it waits for this.
 */
export function textFontSettled(): boolean {
  return settled;
}

export function subscribeTextFonts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
