// node scripts/kart3d/hent-terreng.js <out folder>
// Fetches the ground close to the farms (src/kart3d/terreng.json) to <out folder>/terreng.pak, checked against its
// sha256. Run while the image is built (Dockerfile). It never stops the build: without the file the map draws the
// country's own ground (src/services/rfb-terreng.ts).
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

async function fetchGround(folder, { url, bytes, sha256 }, pause = 2000) {
  fs.mkdirSync(folder, { recursive: true });
  let why;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = Buffer.from(await res.arrayBuffer());
      const got = createHash("sha256").update(data).digest("hex");
      if (data.length !== bytes || got !== sha256) throw new Error(`${data.length} bytes with sha256 ${got}`);
      const out = path.join(folder, "terreng.pak");
      fs.writeFileSync(out, data);
      fs.utimesSync(out, 0, 0); // the same file gives the same layer, so a deploy does not send it again
      return null;
    } catch (err) {
      why = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * pause));
    }
  }
  return why;
}

module.exports = { fetchGround };

if (require.main === module) {
  const wanted = JSON.parse(fs.readFileSync(path.join(__dirname, "../../src/kart3d/terreng.json"), "utf8"));
  fetchGround(process.argv[2], wanted).then((why) => {
    if (why) console.warn(`WARNING: no ground close to the farms in this image (${wanted.url}): ${why.message}`);
    else console.log(`the ground close to the farms: ${wanted.bytes} bytes`);
  });
}
