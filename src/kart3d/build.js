// Packs the browser files of the 3D map: node src/kart3d/build.js [folder] (default src/kart3d/ut, npm run build:kart3d).
// scripts/build-dist.js calls it for the image, scripts/testmiljo/launch.ts before the test environment starts.
// It lies here, not in scripts/, because the image's build stage copies src/ whole but only named files of scripts/.
//
// Every file gets a hash of its content in its name, so browsers may keep it for a year (services/rfb-kart-filer.ts).
// The app does not compress its answers, so JavaScript and heights also get a .br and a .gz copy beside them here.
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const esbuild = require("esbuild");

const URL_PREFIX = "/kart3d/"; // KART3D_URL_PREFIX in services/rfb-kart-filer.ts
const TYPES = { ".js": "text/javascript; charset=utf-8", ".bin": "application/octet-stream", ".webp": "image/webp", ".woff2": "font/woff2", ".mp4": "video/mp4" };
/** Pictures, the films and the page's typeface: hashed like the rest, found in the manifest by their own name. */
const LOOSE = [["bilder", ".webp"], ["film", ".webp"], ["film", ".mp4"], ["font", ".woff2"]];
const COMPRESSED = new Set([".js", ".bin"]);

function buildKart3d(outdir = path.join(__dirname, "ut")) {
  const at = (file) => path.join(__dirname, file);
  const common = {
    bundle: true, minify: true, format: "esm", target: ["es2022"], platform: "browser", outdir, write: false,
    legalComments: "eof", // three.js is MIT: its notice follows the code
    loader: { ".bin": "file", ".webp": "file" }, publicPath: URL_PREFIX, logLevel: "warning",
    entryNames: "[name]-[hash]", chunkNames: "[name]-[hash]", assetNames: "[name]-[hash]",
  };
  // The worker first: the map holds its address.
  const worker = esbuild.buildSync({ ...common, format: "iife", entryPoints: { arbeider: at("terreng-arbeider.js") } });
  const workerName = path.basename(worker.outputFiles[0].path);
  const map = esbuild.buildSync({
    ...common, splitting: true, metafile: true,
    entryPoints: { forside: at("forside.js"), profil: at("profil.js"), liste: at("liste.js"), side: at("side.js"), produsenter: at("produsenter.js"), paraply: at("paraply.js"), tre: at("tre.js") },
    define: { KART3D_WORKER_URL: JSON.stringify(URL_PREFIX + workerName) },
  });
  // «Veien dit» draws no map and shares no code. Packed alone: one more entry above gives every file there a new name.
  const veien = esbuild.buildSync({ ...common, metafile: true, entryPoints: { veien: at("veien.js") } });

  fs.rmSync(outdir, { recursive: true, force: true });
  fs.mkdirSync(outdir, { recursive: true });
  const files = {};
  for (const { path: file, contents } of [...worker.outputFiles, ...map.outputFiles, ...veien.outputFiles]) {
    const name = path.basename(file);
    const ext = path.extname(name);
    if (!TYPES[ext]) throw new Error(`src/kart3d/build.js: no content type for ${name}`);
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
  const entries = {};
  for (const [file, output] of Object.entries({ ...map.metafile.outputs, ...veien.metafile.outputs })) {
    if (output.entryPoint) entries[path.basename(output.entryPoint, ".js")] = path.basename(file);
  }
  for (const [folder, ext] of LOOSE) {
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

module.exports = { buildKart3d };

if (require.main === module) {
  const manifest = buildKart3d(process.argv[2] && path.resolve(process.argv[2]));
  for (const [name, f] of Object.entries(manifest.files)) {
    console.log(`${name.padEnd(30)} ${String(f.bytes).padStart(9)} bytes${f.br ? `, ${f.br} with brotli` : ""}`);
  }
}
