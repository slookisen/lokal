# The two still pictures, from out/norge-bred.png and out/norge-hoy.png: a green shadow and the porcelain as light as in the
# live map (glasur.js), as WebP in two widths. usage: python stillbilder.py <src/porselen/bilder>
from PIL import Image; import numpy as np, sys, os
ut=sys.argv[1].rstrip('/')+'/'
for k,w in (('bred',1900),('hoy',1100)):
    a=np.asarray(Image.open(f'out/norge-{k}.png').convert('RGBA')).astype(float); rgb,al=a[...,:3],a[...,3:]
    lum=rgb.max(-1,keepdims=True)/255; rgb=rgb+np.array([9,42,36])*(1-np.clip(lum*2.2,0,1))
    sat=(rgb.max(-1,keepdims=True)-rgb.min(-1,keepdims=True))/np.maximum(rgb.max(-1,keepdims=True),1); por=np.clip(1-sat*4.5,0,1)*np.clip(lum*2.2-.6,0,1); rgb=rgb*(1+.075*por)
    im=Image.fromarray(np.dstack([np.clip(rgb,0,255),al]).round().astype('uint8'),'RGBA'); im.save(ut+f'norge-{k}.webp',quality=84,method=6,alpha_quality=88); print(k,im.size,os.path.getsize(ut+f'norge-{k}.webp'))
    if k=='bred': im.resize((1140,900),Image.LANCZOS).save(ut+'norge-bred-liten.webp',quality=82,method=6,alpha_quality=85); print(os.path.getsize(ut+'norge-bred-liten.webp'))
    else: im.resize((720,982),Image.LANCZOS).save(ut+'norge-hoy-liten.webp',quality=80,method=6,alpha_quality=85); print(os.path.getsize(ut+'norge-hoy-liten.webp'))
