/**
 * Reads the frame index the frame-accuracy fixtures draw at the center of every frame (see
 * make-frame-fixtures.mjs). Plain JS with no imports and no outside references: the bench also
 * runs `readFrameCode` inside the page through its source text.
 */

/** Side of the barcode block, in source pixels. */
export const CODE_BLOCK = 112;

/**
 * The frame index in a CODE_BLOCK x CODE_BLOCK luma block (row-major, one byte per pixel), or
 * -1 when a cell is ambiguous or the check bits disagree.
 */
export function readFrameCode(luma) {
  const size = 112;
  let index = 0;
  let check = 0;
  for (let cell = 0; cell < 16; cell++) {
    const x0 = 8 + (cell % 4) * 24 + 6;
    const y0 = 8 + Math.floor(cell / 4) * 24 + 6;
    let sum = 0;
    for (let y = y0; y < y0 + 12; y++) {
      for (let x = x0; x < x0 + 12; x++) sum += luma[y * size + x];
    }
    const mean = sum / 144;
    if (mean > 70 && mean < 180) return -1;
    const bit = mean >= 180 ? 1 : 0;
    if (cell < 12) index |= bit << cell;
    else check |= bit << (cell - 12);
  }
  return (index * 7 + 3) % 16 === check ? index : -1;
}
