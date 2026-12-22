// Loads the terrain in one of two sizes and hands it over as textures.
import {
  DataTexture, HalfFloatType, LinearFilter, LinearMipmapLinearFilter, NoColorSpace, RedFormat, Texture,
} from "./tre.js";
import { metresOf } from "./hoyde.js";
import heightSmall from "./data/hoyde-1024.bin";
import heightLarge from "./data/hoyde-2048.bin";
import normalSmall from "./data/normal-2048.webp";
import normalLarge from "./data/normal-4096.webp";
import maskSmall from "./data/maske-1024.webp";
import maskLarge from "./data/maske-2048.webp";

const SMALL = { height: { url: heightSmall, width: 1024, height: 355 }, normal: normalSmall, mask: maskSmall };
const LARGE = { height: { url: heightLarge, width: 2048, height: 710 }, normal: normalLarge, mask: maskLarge };

/* global KART3D_WORKER_URL -- set by build.js */
function unpack(files) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(KART3D_WORKER_URL);
    const done = (finish, value) => { worker.terminate(); finish(value); };
    worker.onmessage = ({ data }) => (data.error ? done(reject, new Error(data.error)) : done(resolve, data));
    worker.onerror = (e) => { e.preventDefault(); done(reject, new Error("the terrain worker did not start")); };
    worker.postMessage(files);
  });
}

function imageTexture(bitmap, anisotropy) {
  const t = new Texture(bitmap);
  t.flipY = false;
  t.colorSpace = NoColorSpace;
  t.minFilter = LinearMipmapLinearFilter;
  t.anisotropy = anisotropy;
  t.needsUpdate = true;
  t.onUpdate = () => { bitmap.close(); t.onUpdate = null; };
  return t;
}

export async function loadTerrain({ small }) {
  const files = small ? SMALL : LARGE;
  const { width, height } = files.height;
  const { heights, half, normals, masks } = await unpack(files);
  const heightTexture = new DataTexture(half, width, height, RedFormat, HalfFloatType);
  heightTexture.minFilter = heightTexture.magFilter = LinearFilter;
  heightTexture.needsUpdate = true;
  const clamp = (n, max) => Math.min(max, Math.max(0, Math.round(n)));
  return {
    textures: [heightTexture, imageTexture(normals, small ? 4 : 8), imageTexture(masks, 4)],
    /** Metres above sea at a column and row given as 0-1 (toMap). */
    metresAt: (x, y) => metresOf(heights[clamp(y * height, height - 1) * width + clamp(x * width, width - 1)]),
  };
}
