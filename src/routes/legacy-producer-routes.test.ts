/**
 * The prototype's unused producer/product routes stay removed.
 * Run alone: npx tsx src/routes/legacy-producer-routes.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import producerRoutes from "./producer";

const SRC = path.join(__dirname, "..");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return p.endsWith(".ts") && !p.endsWith(".test.ts") ? [p] : [];
  });
}

export async function runLegacyProducerRoutesTests(): Promise<void> {
  // Mounted as in src/index.ts.
  const app = express();
  app.use(express.json());
  app.use("/api/producers", producerRoutes);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const paths = [
      "/api/producers",
      "/api/producers/x/products",
      "/api/producers/x/inventory",
      "/api/producers/x/sold-out/y",
      "/api/producers/x/scan",
      "/api/producers/x/quick-price",
      "/api/products/x/scan",
      "/api/products/x/quick-price",
    ];
    for (const p of paths) {
      const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(r.status, 404, `POST ${p}`);
    }
    const read = await fetch(`${base}/api/producers/unknown-id`);
    assert.equal(read.status, 404);
    assert.equal(((await read.json()) as { success: boolean }).success, false, "the read route still answers with JSON");
  } finally {
    server.close();
  }

  // The app itself: only producerRoutes on these prefixes, and no source file
  // outside the module uses the image provider or the upload parser.
  const index = fs.readFileSync(path.join(SRC, "index.ts"), "utf8");
  const mounts = index.split("\n").filter((l) => /^\s*app\.\w+\(\s*["'`]\/api\/(producers|products)\b/.test(l));
  assert.deepEqual(mounts, ['app.use("/api/producers", producerRoutes);']);
  const users = sourceFiles(SRC).filter((f) =>
    /(from\s+|require\(\s*|import\(\s*)["'][^"']*(vision-provider|multer)["']/.test(fs.readFileSync(f, "utf8")));
  assert.deepEqual(users.map((f) => path.relative(SRC, f)), []);
}

if (require.main === module) {
  runLegacyProducerRoutesTests().then(
    () => { console.log("legacy-producer-routes: ok"); process.exit(0); },
    (e) => { console.error(e); process.exit(1); },
  );
}
