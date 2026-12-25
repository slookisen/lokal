/**
 * Moves pins that would cover each other apart sideways, so every number can be read. `pins`: { x, y } in pixels;
 * `room`: how far apart two pins must be. The needed distance shrinks smoothly with the height between them, so
 * nothing jumps while the map moves.
 */
export function spread(pins, room) {
  const out = pins.map((p) => ({ ...p }));
  for (let pass = 0; pass < 12; pass++) {
    let moved = false;
    for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        const [a, b] = [out[i], out[j]];
        const high = Math.abs(a.y - b.y);
        if (high >= room) continue;
        const [left, right] = a.x <= b.x ? [a, b] : [b, a];
        const short = Math.sqrt(room * room - high * high) - (right.x - left.x);
        if (short <= 0.01) continue;
        left.x -= short / 2;
        right.x += short / 2;
        moved = true;
      }
    }
    if (!moved) break;
  }
  return out;
}
