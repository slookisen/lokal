"""Makes the ground close to the producers for the 3D map (src/kart3d/naer.js): one file, rfb-terreng-<n>.pak.

    python -X utf8 scripts/kart3d/lag-terreng.py <points.json> <cache folder> <out.pak> [workers]

points.json is the answer of GET /api/kart/rfb. The cache folder keeps the fetched and the finished squares, so a new
run only makes what is missing. Needs numpy, Pillow and rasterio. When the file is made: put it in a GitHub release of
this repo, and its address, size and sha256 in src/kart3d/terreng.json (src/kart3d/data/LES-MEG.md says how).

Two kinds of squares, in the map's own axes (src/kart3d/projeksjon.js):
  n<i>_<j>        36 x 36 km around u = 12 i, v = 12 j (km): every producer has one with at least 12 km to its edge
  b<lat>_<lng>    144 x 144 km around a place on a grid of 1/3 x 2/3 degrees

Sources (the pages credit them): heights from Terrain Tiles on AWS, zoom 11 and 10, where Norway is Kartverket's
data; fields, forest and water from ESA WorldCover 2021 (CC BY 4.0).

A square: five uint32 (LE) - the length of its three parts, the height step (1 / Q metres) and the rows left out - and
  1. heights, SIDE x SIDE uint16: the difference from left + above - diagonal, zigzagged, low bytes first, deflated
  2. webp 1024 x 1024: slope along u, slope along v, how open it lies
  3. webp 512 x 512: field, forest, water
The file: a uint32 (LE) with the length of the index, the index as JSON {"v": 1, "tiles": {name: [offset, length]}} with
offsets from the end of the index, and then the squares.
"""
import concurrent.futures as cf, io, json, math, os, struct, sys, threading, time, urllib.request, zlib

import numpy as np
from PIL import Image

THETA, LAT0, LNG0, R = 0.9582014915168883, math.radians(64.9), math.radians(15), 6371.0
GRID_KM, NEAR_KM, WIDE_KM = 12, 18.0, 72.0  # as in src/kart3d/naer.js
# Places other pages look out over, without a producer there.
ALSO = [(68.13, 13.55), (59.75, 10.60), (60.72, 10.75), (60.33, 6.65), (63.87, 11.28), (61.40, 7.40), (58.75, 5.65)]


def to_plane(lat, lng):
    la, d = math.radians(lat), math.radians(lng) - LNG0
    c = math.acos(min(1, math.sin(LAT0) * math.sin(la) + math.cos(LAT0) * math.cos(la) * math.cos(d)))
    k = 1 if c < 1e-9 else c / math.sin(c)
    x = R * k * math.cos(la) * math.sin(d)
    y = R * k * (math.cos(LAT0) * math.sin(la) - math.sin(LAT0) * math.cos(la) * math.cos(d))
    return x * math.cos(THETA) + y * math.sin(THETA), y * math.cos(THETA) - x * math.sin(THETA)


def from_plane(u, v):
    x, y = u * math.cos(THETA) - v * math.sin(THETA), u * math.sin(THETA) + v * math.cos(THETA)
    r = np.hypot(x, y) + 1e-9
    c = r / R
    la = np.arcsin(np.cos(c) * math.sin(LAT0) + y * np.sin(c) * math.cos(LAT0) / r)
    ln = LNG0 + np.arctan2(x * np.sin(c), r * math.cos(LAT0) * np.cos(c) - y * math.sin(LAT0) * np.sin(c))
    return np.degrees(la), np.degrees(ln)


def js_round(x):
    return math.floor(x + 0.5)


def names_for(lat, lng):
    u, v = to_plane(lat, lng)
    return f"n{js_round(u / GRID_KM)}_{js_round(v / GRID_KM)}", f"b{js_round(lat * 3) / 3:.2f}_{js_round(lng * 1.5) / 1.5:.2f}"


def middle_of(name):
    a, b = name[1:].split("_")
    return (int(a) * GRID_KM, int(b) * GRID_KM) if name[0] == "n" else to_plane(float(a), float(b))


def places(u0, v0, n, half):
    """Row 0 is the largest v, column 0 the smallest u: the same way round as the map's own pictures."""
    a = (np.arange(n) + 0.5) / n * 2 * half - half
    return from_plane(*np.meshgrid(u0 + a, v0 - a))


def tile(folder, z, x, y):
    f = os.path.join(folder, f"{z}_{x}_{y}.png")
    if not os.path.exists(f):
        for attempt in range(4):
            try:
                b = urllib.request.urlopen(f"https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png", timeout=30).read()
                break
            except Exception:
                if attempt == 3: raise
                time.sleep(1 + attempt)
        t = f"{f}.{os.getpid()}.{threading.get_ident()}"
        with open(t, "wb") as h: h.write(b)
        try: os.replace(t, f)
        except PermissionError:  # Windows: another worker just wrote the same picture and is reading it
            os.remove(t)
            if not os.path.exists(f): raise
    a = np.asarray(Image.open(f).convert("RGB"), np.float32)
    return a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768


def between(m, x, y):
    x, y = np.clip(x, 0, m.shape[1] - 1.001), np.clip(y, 0, m.shape[0] - 1.001)
    i, j = x.astype(int), y.astype(int)
    fx, fy = x - i, y - j
    return (m[j, i] * (1 - fx) + m[j, i + 1] * fx) * (1 - fy) + (m[j + 1, i] * (1 - fx) + m[j + 1, i + 1] * fx) * fy


def heights(folder, u0, v0, n, half, z):
    la, ln = places(u0, v0, n, half)
    k = 2 ** z * 256
    px = (ln + 180) / 360 * k
    py = (1 - np.log(np.tan(np.radians(la)) + 1 / np.cos(np.radians(la))) / math.pi) / 2 * k
    x0, x1, y0, y1 = int(px.min() // 256), int(px.max() // 256), int(py.min() // 256), int(py.max() // 256)
    m = np.zeros(((y1 - y0 + 1) * 256, (x1 - x0 + 1) * 256), np.float32)
    wanted = [(x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]
    with cf.ThreadPoolExecutor(8) as e:
        for (x, y), a in zip(wanted, e.map(lambda q: tile(folder, z, *q), wanted)):
            m[(y - y0) * 256:(y - y0 + 1) * 256, (x - x0) * 256:(x - x0 + 1) * 256] = a
    return between(m, px - x0 * 256 - 0.5, py - y0 * 256 - 0.5), la, ln


def cover(la, ln):
    import rasterio
    from rasterio.windows import from_bounds
    out = np.zeros(la.shape, np.uint8)
    n0, e0 = np.floor(la / 3).astype(int) * 3, np.floor(ln / 3).astype(int) * 3
    for n, e in np.unique(np.stack([n0.ravel(), e0.ravel()], 1), axis=0).tolist():
        m = (n0 == n) & (e0 == e)
        url = f"/vsicurl/https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_N{n:02d}E{e:03d}_Map.tif"
        try:
            with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", CPL_VSIL_CURL_ALLOWED_EXTENSIONS=".tif", GDAL_HTTP_MAX_RETRY=4, GDAL_HTTP_RETRY_DELAY=1), rasterio.open(url) as d:
                south, north, west, east = la[m].min(), la[m].max() + 1e-4, ln[m].min(), ln[m].max() + 1e-4
                r = d.read(1, window=from_bounds(west, south, east, north, d.transform), out_shape=(1100, 1100))
        except rasterio.errors.RasterioIOError as err:
            if "404" in str(err) or "does not exist" in str(err): continue  # all sea: the source has no file there
            raise
        y, x = (north - la[m]) / (north - south) * 1099, (ln[m] - west) / (east - west) * 1099
        out[m] = r[np.clip(y, 0, 1099).astype(int), np.clip(x, 0, 1099).astype(int)]
    return out


def blur(a, s):
    """Close to a Gaussian: three moving averages each way."""
    r = max(1, int(round(s * 0.97))) if s > 0.6 else 1
    a = a.astype(np.float64)
    for ax in (0, 1):
        for _ in range(3 if s > 1 else 1):
            c = np.cumsum(np.pad(a, [(r + 1, r) if i == ax else (0, 0) for i in (0, 1)], mode="edge"), axis=ax)
            n = a.shape[ax]
            a = (np.take(c, range(2 * r + 1, 2 * r + 1 + n), axis=ax) - np.take(c, range(0, n), axis=ax)) / (2 * r + 1)
    return a.astype(np.float32)


def smaller(a, n):
    return np.asarray(Image.fromarray(a.astype(np.float32), "F").resize((n, n), Image.BOX))


def webp(channels, quality):
    b = io.BytesIO()
    Image.fromarray(np.dstack(channels).round().clip(0, 255).astype(np.uint8)).save(b, "WEBP", quality=quality, method=5)
    return b.getvalue()


def packed_heights(h, k, q):
    """`h` in eighths of a metre."""
    w = h.shape[0] // k
    v = np.floor(h.reshape(w, k, w, k).astype(np.float64).mean((1, 3)) / q + 0.5).astype(np.int64)
    p = np.pad(v, ((1, 0), (1, 0)))
    guess = p[1:, :-1] + p[:-1, 1:] - p[:-1, :-1]
    guess[0, :], guess[:, 0] = p[1, :-1], p[:-1, 1]
    guess[0, 0] = 0
    d = (v - guess + 131072) & 65535
    zz = np.where(d < 32768, d * 2, (65536 - d) * 2 - 1).astype(np.uint16).ravel()
    c = zlib.compressobj(9, zlib.DEFLATED, -15)
    return c.compress((zz & 255).astype(np.uint8).tobytes() + (zz >> 8).astype(np.uint8).tobytes()) + c.flush()


def make(name, cache):
    done = os.path.join(cache, "ruter", name + ".bin")
    if os.path.exists(done): return name
    half, z = (NEAR_KM, 11) if name[0] == "n" else (WIDE_KM, 10)
    u0, v0 = middle_of(name)
    metres, _, _ = heights(os.path.join(cache, "fliser"), u0, v0, 1024, half, z)
    metres = np.maximum(metres, 0)
    step = 2 * half * 1000 / 1024
    gy, gx = np.gradient(metres, step)
    slope = lambda s: s / (1 + np.abs(s)) * 127.5 + 127.5
    open_ = np.ones_like(metres)  # how open it lies: held against the higher land around
    for r in (6, 18, 48): open_ -= np.clip((blur(metres, r) - metres) / (r * step) * 1.1, -0.12, 0.34)
    n = webp([slope(gx), slope(gy), np.clip(open_, 0, 1) * 255], 88)
    d = cover(*places(u0, v0, 1024, half))
    d[d == 0] = 80
    kind = lambda *q: sum(w * (d == c) for c, w in q).astype(np.float32)
    layers = [kind((40, 1), (30, 0.62), (90, 0.3), (50, 0.35)), kind((10, 1), (20, 0.4)), kind((80, 1))]
    c = webp([smaller(blur(a * 255, s), 512) for a, s in zip(layers, (1.6, 1.6, 1.1))], 86)
    k, q = (2, 8) if name[0] == "b" else (1, 4)  # far off every other point and whole metres; close by all, in half metres
    h = packed_heights((smaller(metres, 360) * 8).round().clip(0, 65535).astype(np.uint16), k, q)
    t = f"{done}.{os.getpid()}"
    with open(t, "wb") as f: f.write(struct.pack("<5I", len(h), len(n), len(c), q, k) + h + n + c)
    os.replace(t, done)
    return name


def main():
    points, cache, out = sys.argv[1:4]
    workers = int(sys.argv[4]) if len(sys.argv) > 4 else 4
    for f in ("fliser", "ruter"): os.makedirs(os.path.join(cache, f), exist_ok=True)
    where = [(p["lat"], p["lng"]) for p in json.load(open(points, encoding="utf-8"))["points"]] + ALSO
    names = sorted({n for lat, lng in where for n in names_for(lat, lng)})
    began, failed = time.time(), []
    with cf.ProcessPoolExecutor(workers) as e:
        jobs = {e.submit(make, n, cache): n for n in names}
        for i, j in enumerate(cf.as_completed(jobs), 1):
            if j.exception(): failed.append(f"{jobs[j]}: {j.exception()!r}")
            if i % 50 == 0: print(f"{i}/{len(names)}, {time.time() - began:.0f} s", flush=True)
    if failed: sys.exit("\n".join(["NOT made:", *failed[:20]]))
    index, at = {}, 0
    for n in names:
        size = os.path.getsize(os.path.join(cache, "ruter", n + ".bin"))
        index[n] = [at, size]
        at += size
    head = json.dumps({"v": 1, "tiles": index}, separators=(",", ":")).encode()
    with open(out, "wb") as f:
        f.write(struct.pack("<I", len(head)) + head)
        for n in names: f.write(open(os.path.join(cache, "ruter", n + ".bin"), "rb").read())
    print(f"{len(names)} squares, {os.path.getsize(out) / 1e6:.1f} MB, {time.time() - began:.0f} s")


if __name__ == "__main__":
    main()
