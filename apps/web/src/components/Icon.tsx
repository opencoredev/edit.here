import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import type { CSSProperties } from "react";

export type { IconSvgElement };

/**
 * App icon: a decorative Hugeicons stroke glyph at a consistent weight. Size it with a `size-*`
 * class (the class wins over the default size), color it with `text-*`.
 */
export function Icon({
  icon,
  className,
  strokeWidth = 1.75,
  style,
}: {
  icon: IconSvgElement;
  className?: string | undefined;
  /** Heavier strokes only for tiny marks, such as a check inside a 20px swatch. */
  strokeWidth?: number | undefined;
  style?: CSSProperties | undefined;
}) {
  return (
    <HugeiconsIcon
      icon={icon}
      size={16}
      strokeWidth={strokeWidth}
      {...(style === undefined ? {} : { style })}
      {...(className === undefined ? {} : { className })}
      aria-hidden={true}
      focusable="false"
    />
  );
}
