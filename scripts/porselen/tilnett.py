# The mirrors and the frames of the tooth, from Blender's PNGs to the WebP files of the pages.
# usage: python tilnett.py <src/porselen/bilder> ; reads out/speil.png, out/speil-stort.png and serie/<slug>-NN.png
from PIL import Image
import numpy as np, glob, os, sys
ut = sys.argv[1].rstrip('/') + '/'
def s(x): t = np.clip(x, 0, 1); return t * t * (3 - 2 * t)
# The shadow fades out to the left, up and down; the handle goes all the way to the right edge, where the page ends.
for n in ('speil', 'speil-stort'):
    if not os.path.exists(f'out/{n}.png'): continue
    a = np.asarray(Image.open(f'out/{n}.png').convert('RGBA')).astype(np.float32); R = a.shape[0]
    y, x = np.mgrid[0:R, 0:R] / (R - 1.)
    f = s(x / .09) * s(y / .05) * s((1 - y) / .16) * s((1 - x) / .16)
    al = a[..., 3]; solid = s((al - 238) / 16.)  # mirror and handle, not shadow
    shadow = np.clip((al - 34) / 221., 0, 1) * .8  # without the room's own shade, lighter, green as the ground
    a[..., 3] = solid * al + (1 - solid) * 255 * shadow * f
    g = (1 - solid)[..., None] * .6; a[..., :3] = a[..., :3] * (1 - g) + np.array([14, 62, 54]) * g
    Image.fromarray(a.round().astype(np.uint8)).save(ut + n + '.webp', quality=86, method=6, alpha_quality=88)
    print(n, os.path.getsize(ut + n + '.webp') // 1024, 'KB')
os.makedirs(ut + 'tann', exist_ok=True); total = 0
for p in sorted(glob.glob('serie/*-[0-9][0-9].png')):
    o = ut + 'tann/' + os.path.basename(p)[:-4] + '.webp'
    if not os.path.exists(o) or os.path.getmtime(o) < os.path.getmtime(p):
        # The shadow on the table fades out towards the sides and down, so the picture's edge is not seen.
        a = np.asarray(Image.open(p).convert('RGBA')).astype(np.float32); R = a.shape[0]; y, x = np.mgrid[0:R, 0:R] / (R - 1.)
        solid = s((a[..., 3] - 225) / 25.); a[..., 3] *= solid + (1 - solid) * s(x / .16) * s((1 - x) / .16) * s((1 - y) / .12)
        Image.fromarray(a.round().astype(np.uint8)).save(o, quality=80, method=6, alpha_quality=80)
    total += os.path.getsize(o)
print('frames', len(glob.glob(ut + 'tann/*.webp')), total // 1024, 'KB')
