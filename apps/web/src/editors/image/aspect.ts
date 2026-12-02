export const ASPECT_PRESETS = ["free", "1:1", "4:3", "16:9", "9:16"] as const;

export type AspectPreset = (typeof ASPECT_PRESETS)[number];

export function isAspectPreset(value: unknown): value is AspectPreset {
  return ASPECT_PRESETS.some((preset) => preset === value);
}

const ASPECT_RATIOS: Record<AspectPreset, "free" | number> = {
  free: "free",
  "1:1": 1,
  "4:3": 4 / 3,
  "16:9": 16 / 9,
  "9:16": 9 / 16,
};

export function aspectRatioOf(preset: AspectPreset): "free" | number {
  return ASPECT_RATIOS[preset];
}

/** The preset after a quarter turn: 16:9 becomes 9:16; 4:3 has no portrait twin, so it frees. */
const TURNED: Record<AspectPreset, AspectPreset> = {
  free: "free",
  "1:1": "1:1",
  "4:3": "free",
  "16:9": "9:16",
  "9:16": "16:9",
};

export function turnAspect(preset: AspectPreset): AspectPreset {
  return TURNED[preset];
}

/** True when `size` has the preset's ratio, within a pixel of rounding. */
export function aspectFits(
  preset: AspectPreset,
  size: { readonly width: number; readonly height: number },
): boolean {
  const ratio = aspectRatioOf(preset);
  if (ratio === "free") return true;
  return Math.abs(size.width / size.height - ratio) <= 2 / Math.min(size.width, size.height);
}
