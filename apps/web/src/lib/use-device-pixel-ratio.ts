import { useSyncExternalStore } from "react";

/**
 * A `resolution` query matches only the ratio it names, so each change listens again for the
 * next one: moving a window to another display or zooming the page changes it.
 */
function subscribeDevicePixelRatio(onChange: () => void): () => void {
  let media = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  const changed = () => {
    media.removeEventListener("change", changed);
    media = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    media.addEventListener("change", changed);
    onChange();
  };
  media.addEventListener("change", changed);
  return () => media.removeEventListener("change", changed);
}

/** Device pixels per CSS pixel, re-rendering when it changes. */
export function useDevicePixelRatio(): number {
  return useSyncExternalStore(
    subscribeDevicePixelRatio,
    () => window.devicePixelRatio,
    () => 1,
  );
}
