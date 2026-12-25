// A worker: fetches and unpacks the terrain away from the page's own thread, so scrolling and typing never wait.
import { decodeHeights, toHalfFloats } from "./hoyde.js";

async function get(url) {
  const answer = await fetch(url);
  if (!answer.ok) throw new Error(`${url}: ${answer.status}`);
  return answer;
}

async function picture(url) {
  const blob = await (await get(url)).blob();
  // The channels are numbers, not colours: no colour profile and no alpha may touch them.
  return createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
}

self.onmessage = async ({ data: { height, normal, mask } }) => {
  try {
    const [heights, normals, masks] = await Promise.all([
      get(height.url).then((a) => a.arrayBuffer()).then((b) => decodeHeights(new Uint8Array(b), height.width, height.height)),
      picture(normal), picture(mask),
    ]);
    const half = toHalfFloats(heights);
    self.postMessage({ heights, half, normals, masks }, [heights.buffer, half.buffer, normals, masks]);
  } catch (err) {
    self.postMessage({ error: String(err) });
  }
};
