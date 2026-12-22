// The height map's file format (data/LES-MEG.md): a 10-bit value per point, the square root of the height so the
// lowland gets the finest steps, stored as the difference from what the three neighbours predict. That packs four
// times smaller than plain numbers. Reading it is one pass over the file.
export const MAX_METRES = 2210;
const STEPS = 1023;

export function metresOf(value) {
  return (value / STEPS) ** 2 * MAX_METRES;
}

/** The file's bytes to one 10-bit value per point, row by row from the coast side. */
export function decodeHeights(bytes, width, height) {
  const n = width * height;
  if (bytes.length !== n * 2) throw new Error(`height map: ${bytes.length} bytes, expected ${n * 2}`);
  const values = new Uint16Array(n);
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      const zigzag = bytes[i] | (bytes[n + i] << 8);
      const difference = (zigzag >>> 1) ^ -(zigzag & 1);
      const left = x ? values[i - 1] : 0;
      const up = y ? values[i - width] : 0;
      const upLeft = x && y ? values[i - width - 1] : 0;
      values[i] = left + up - upLeft + difference;
    }
  }
  return values;
}

/** A height in metres as the bits of a 16-bit float (never negative, never above MAX_METRES). */
export function halfFloatBits(metres) {
  if (metres < 2 ** -14) return Math.round(metres * 2 ** 24);
  const exponent = Math.floor(Math.log2(metres));
  const mantissa = Math.round((metres / 2 ** exponent - 1) * 1024);
  return ((exponent + 15) << 10) + mantissa;
}

/** The values as 16-bit floats in metres, for the graphics card. */
export function toHalfFloats(values) {
  const table = Uint16Array.from({ length: STEPS + 1 }, (_, v) => halfFloatBits(metresOf(v)));
  return Uint16Array.from(values, (v) => table[v]);
}
