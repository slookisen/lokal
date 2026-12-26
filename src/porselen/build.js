// Packs the browser files of Finn-tannlege's porcelain pages: node src/porselen/build.js [folder] (default src/porselen/ut,
// npm run build:porselen). scripts/build-dist.js calls it for the image, scripts/testmiljo/launch.ts for the test environment.
// As src/kart3d/build.js, which this follows: every file has a hash of its content in its name, and scripts and heights
// get a .br and a .gz copy beside them.
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const esbuild = require("esbuild");

const URL_PREFIX = "/porselen/"; // PORSELEN_URL_PREFIX in services/dental-porselen-filer.ts
const TYPES = { ".js": "text/javascript; charset=utf-8", ".bin": "application/octet-stream", ".webp": "image/webp", ".woff2": "font/woff2" };
/** Pictures and the typeface: found in the manifest by their own name («norge-bred.webp», «endodonti-07.webp»). */
const LOOSE = [["bilder", ".webp"], ["bilder/tann", ".webp"], ["font", ".woff2"]];
const COMPRESSED = new Set([".js", ".bin"]);
/** The pages' scripts. kart.js is split off: only a machine that shows the live map fetches it. So is gatekart.js, with
 * Leaflet and its own styles: only somebody who opens the street map does. */
const PAGES = ["side", "forside", "klinikker"];

function buildPorselen(outdir = path.join(__dirname, "ut")) {
  const at = (file) => path.join(__dirname, file);
  const result = esbuild.buildSync({
    entryPoints: Object.fromEntries(PAGES.filter((p) => fs.existsSync(at(`${p}.js`))).map((p) => [p, at(`${p}.js`)])),
    bundle: true, minify: true, splitting: true, metafile: true, format: "esm", target: ["es2022"], platform: "browser",
    outdir, write: false, legalComments: "none", loader: { ".bin": "file", ".webp": "file", ".css": "text" }, publicPath: URL_PREFIX,
    entryNames: "[name]-[hash]", chunkNames: "[name]-[hash]", assetNames: "[name]-[hash]", logLevel: "warning",
  });

  fs.rmSync(outdir, { recursive: true, force: true });
  fs.mkdirSync(outdir, { recursive: true });
  const files = {};
  const entries = {};
  for (const { path: file, contents } of result.outputFiles) {
    const name = path.basename(file);
    const ext = path.extname(name);
    if (!TYPES[ext]) throw new Error(`src/porselen/build.js: no content type for ${name}`);
    const body = Buffer.from(contents);
    fs.writeFileSync(path.join(outdir, name), body);
    files[name] = { type: TYPES[ext], bytes: body.length };
    if (!COMPRESSED.has(ext)) continue;
    const br = zlib.brotliCompressSync(body, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length },
    });
    const gz = zlib.gzipSync(body, { level: 9 });
    fs.writeFileSync(path.join(outdir, `${name}.br`), br);
    fs.writeFileSync(path.join(outdir, `${name}.gz`), gz);
    Object.assign(files[name], { br: br.length, gz: gz.length });
  }
  for (const [file, output] of Object.entries(result.metafile.outputs)) {
    if (output.entryPoint) entries[path.basename(output.entryPoint, ".js")] = path.basename(file);
  }
  for (const [folder, ext] of LOOSE) {
    if (!fs.existsSync(at(folder))) continue;
    for (const file of fs.readdirSync(at(folder)).filter((f) => f.endsWith(ext)).sort()) {
      const body = fs.readFileSync(path.join(at(folder), file));
      const hash = crypto.createHash("sha256").update(body).digest("hex").slice(0, 8);
      const name = `${path.basename(file, ext)}-${hash}${ext}`;
      fs.writeFileSync(path.join(outdir, name), body);
      files[name] = { type: TYPES[ext], bytes: body.length };
      entries[file] = name;
    }
  }
  const manifest = { entries, files };
  fs.writeFileSync(path.join(outdir, "manifest.json"), JSON.stringify(manifest, null, 1) + "\n");
  return manifest;
}

module.exports = { buildPorselen };

if (require.main === module) {
  const manifest = buildPorselen(process.argv[2] && path.resolve(process.argv[2]));
  let total = 0;
  for (const [name, f] of Object.entries(manifest.files)) {
    total += f.br ?? f.bytes;
    if (!/-\d\d-[0-9a-f]{8}\.webp$/.test(name)) console.log(`${name.padEnd(34)} ${String(f.bytes).padStart(9)} bytes${f.br ? `, ${f.br} with brotli` : ""}`);
  }
  console.log(`${Object.keys(manifest.files).length} files, ${Math.round(total / 1024)} KB as sent`);
}
