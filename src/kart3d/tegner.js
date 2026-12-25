// Opens the graphics card for a canvas: the map and the field both draw with what comes out of this.
import { LinearSRGBColorSpace, NoToneMapping, WebGLRenderer } from "./tre.js";

/** A graphics card drawn by the processor: the still picture is better. */
const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render/i;

/** Null when this browser has no graphics card fit for 3D. */
export function createRenderer(canvas) {
  // Asked for here: three.js would write an error to the console where there is none.
  const context = canvas.getContext("webgl2", {
    alpha: false, antialias: true, powerPreference: "high-performance", failIfMajorPerformanceCaveat: true,
  });
  if (!context) return null;
  // Chrome and Safari answer «WebKit WebGL» and give the card's name through an extension; Firefox gives it at once,
  // and warns in its console when the extension is asked for.
  let card = String(context.getParameter(context.RENDERER));
  if (card.startsWith("WebKit")) {
    const info = context.getExtension("WEBGL_debug_renderer_info");
    if (info) card = String(context.getParameter(info.UNMASKED_RENDERER_WEBGL));
  }
  if (SOFTWARE.test(card)) return null;
  const renderer = new WebGLRenderer({ canvas, context });
  renderer.outputColorSpace = LinearSRGBColorSpace;
  renderer.toneMapping = NoToneMapping;
  renderer.autoClear = false;
  renderer.setClearColor(0, 1);
  return renderer;
}
