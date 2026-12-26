// Packs the browser files of Opplevagent's «Bank på» pages: node src/bankpaa/build.js [folder]
// (default src/bankpaa/ut, npm run build:bankpaa). scripts/build-dist.js calls it for the image,
// scripts/testmiljo/launch.ts before the test environment starts.
//
// The files keep their names; the version, a hash of all of them, is part of their address
// (services/opplevagent-bankpaa-filer.ts). Styles and scripts also get a .br and a .gz copy,
// because the app does not compress its answers.
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const esbuild = require("esbuild");

const TYPES = {
  ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".avif": "image/avif", ".jpg": "image/jpeg",
  ".webp": "image/webp", ".woff2": "font/woff2", ".mp4": "video/mp4",
};
const COMPRESSED = new Set([".js", ".css"]);
// Each page and its styles: the shared rules first, the page's own last.
const PAGES = { forside: ["felles", "forside"], produsenter: ["felles", "produsenter"], eksempel: ["felles", "eksempel"], profil: ["felles", "eksempel", "profil"], enkel: ["felles", "enkel"], typeside: ["felles", "forside", "typeside"], ut: ["felles", "ut"] };
const FOLDERS = ["bilder", "dorer", "font", "klipp", "klipp/bit", "film"];
PAGES.lese = [...PAGES.enkel, "lese"]; // The pages people read: the small pages' styles, and their own.

function buildBankpaa(outdir = path.join(__dirname, "ut")) {
  const at = (file) => path.join(__dirname, file);
  const out = new Map();
  const js = esbuild.buildSync({
    entryPoints: Object.keys(PAGES).map((p) => at(`js/${p}.js`)).filter((f) => fs.existsSync(f)), bundle: true, splitting: true, format: "esm", target: ["es2022"],
    platform: "browser", minify: true, charset: "utf8", outdir: "/ut/js", write: false, chunkNames: "del-[hash]", logLevel: "warning",
  });
  for (const f of js.outputFiles) out.set(`js/${path.basename(f.path)}`, Buffer.from(f.contents));
  for (const [page, styles] of Object.entries(PAGES)) {
    const css = styles.map((f) => fs.readFileSync(at(`css/${f}.css`), "utf8")).join("\n");
    out.set(`css/${page}.css`, Buffer.from(esbuild.transformSync(css, { loader: "css", minify: true, charset: "utf8", target: ["chrome107", "safari16", "firefox110"] }).code));
  }
  for (const folder of FOLDERS) {
    for (const file of fs.readdirSync(at(folder)).sort()) {
      if (TYPES[path.extname(file)]) out.set(`${folder}/${file}`, fs.readFileSync(path.join(at(folder), file)));
    }
  }

  fs.rmSync(outdir, { recursive: true, force: true });
  const files = {};
  const sum = crypto.createHash("sha256");
  for (const name of [...out.keys()].sort()) {
    const body = out.get(name);
    const ext = path.extname(name);
    const file = path.join(outdir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    sum.update(name).update(crypto.createHash("sha256").update(body).digest());
    files[name] = { type: TYPES[ext], bytes: body.length };
    if (!COMPRESSED.has(ext)) continue;
    const br = zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } });
    const gz = zlib.gzipSync(body, { level: 9 });
    fs.writeFileSync(`${file}.br`, br);
    fs.writeFileSync(`${file}.gz`, gz);
    Object.assign(files[name], { br: br.length, gz: gz.length });
  }
  const manifest = { version: sum.digest("hex").slice(0, 10), files };
  fs.writeFileSync(path.join(outdir, "manifest.json"), JSON.stringify(manifest, null, 1) + "\n");
  return manifest;
}

module.exports = { buildBankpaa };

if (require.main === module) {
  const { version, files } = buildBankpaa(process.argv[2] && path.resolve(process.argv[2]));
  for (const [name, f] of Object.entries(files)) {
    console.log(`${name.padEnd(34)} ${String(f.bytes).padStart(9)} bytes${f.br ? `, ${f.br} with brotli` : ""}`);
  }
  console.log(`${version}: ${Object.keys(files).length} files, ${(Object.values(files).reduce((n, f) => n + f.bytes, 0) / 1e6).toFixed(1)} MB`);
}
