# Packs what the porcelain map in the browser reads, from what bake.py wrote: heights, the baked light and the shape of
# the glaze and the gold. usage (in the folder with z.npy, sd.npy, gold.npy and out/bake.png): python pakk.py <src/porselen/data>
import sys, os, numpy as np
from PIL import Image
from scipy import ndimage as nd
ut = sys.argv[1]; z = np.load('z.npy').astype(np.float64); sd = np.load('sd.npy'); gold = np.load('gold.npy')
H, W = z.shape  # rows across the land, columns north
# heights: 1024 x 355, 12 bits, stored as the difference from left + above - above-left, low bytes first (as kart3d/hoyde.js)
low = nd.zoom(nd.gaussian_filter(z, .6), .5, order=1)[:H // 2, :W // 2]
lo, hi = float(low.min()), float(low.max())
q = np.round((low - lo) / (hi - lo) * 4095).astype(np.int32)
p = np.pad(q, ((1, 0), (1, 0))); d = q - (p[1:, :-1] + p[:-1, 1:] - p[:-1, :-1])
u = np.where(d >= 0, d * 2, -d * 2 - 1).astype(np.uint16).ravel()
open(os.path.join(ut, 'hoyde.bin'), 'wb').write((u & 255).astype(np.uint8).tobytes() + (u >> 8).astype(np.uint8).tobytes())
print('heights', q.shape, 'lo', lo, 'hi', hi)
north = lambda a: a.T[::-1]  # picture: north up, the coast to the left
bake = Image.open('out/bake.png').convert('RGBA'); a = np.asarray(bake).astype(np.float64)
# under the see-through edge the colour of the land goes on, so the edge does not get a dark rim
rgb, al = a[..., :3], a[..., 3] / 255; land = north(sd) > 1.5
idx = nd.distance_transform_edt(~land, return_distances=False, return_indices=True)
rgb = rgb[idx[0], idx[1]]
lyshet = Image.fromarray(np.dstack([rgb, np.full(al.shape, 255)]).astype(np.uint8)[..., :3])
lyshet.save(os.path.join(ut, 'lys.webp'), quality=88, method=6)
# shape: slope (red, green), gold (blue). shadow on the table: its own, half size
PX = (999.767608056186 + 973.5057230855766) / W / 100
zz = north(nd.gaussian_filter(z, .7)); gy, gx = np.gradient(zz, PX)
n = np.dstack([-gx, gy, np.ones_like(gx)]); n /= np.linalg.norm(n, axis=2, keepdims=True)
gf = np.clip(north(nd.gaussian_filter(gold, .5)), 0, 1)
form = np.dstack([n[..., 0] * .5 + .5, n[..., 1] * .5 + .5, gf]) * 255
Image.fromarray(np.round(form).astype(np.uint8)).save(os.path.join(ut, 'form.webp'), quality=86, method=6)
sh = Image.fromarray(np.round(np.where(land, 1, al) * 255).astype(np.uint8)).resize((W and H // 2, W // 2), Image.LANCZOS)
sh.convert('RGB').save(os.path.join(ut, 'skygge.webp'), quality=70, method=6)
for f in sorted(os.listdir(ut)): print(f, os.path.getsize(os.path.join(ut, f)))
