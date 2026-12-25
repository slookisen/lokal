# Heights + mask + clinic points -> numpy arrays for the porcelain map: m.npy, no.npy, pts.npy in the working folder.
# usage: python prep.py <src/kart3d/data> <clinics.json, the rows of dental_agents; never in the repo>
import numpy as np, json, math, collections, sys
from PIL import Image
from scipy import ndimage as nd
K=sys.argv[1].rstrip('/')+'/'
W,H=2048,710
b=np.fromfile(K+'hoyde-2048.bin',dtype=np.uint8).astype(np.int64); n=W*H
z=b[:n]|(b[n:]<<8); d=(z>>1)^-(z&1); d=d.reshape(H,W)
v=np.cumsum(np.cumsum(d,axis=0),axis=1)   # inverse of left+up-upleft predictor
print('val range',v.min(),v.max())
m=(v/1023.)**2*2210
mask=np.asarray(Image.open(K+'maske-2048.webp').convert('RGB')).astype(float)/255
print('mask',mask.shape,[ (mask[...,i].min(),mask[...,i].max(),mask[...,i].mean()) for i in range(3)])
no=mask[...,0]
np.save('m.npy',m); np.save('no.npy',no)
A=dict(u0=-973.5057230855766,u1=999.767608056186,v0=-317.677796527782,v1=366.5794519333963)
TH=0.9582014915168883; LA=math.radians(64.9); LN=math.radians(15)
def plane(lat,lng):
    la=math.radians(lat); dl=math.radians(lng)-LN
    c=math.acos(max(-1,min(1,math.sin(LA)*math.sin(la)+math.cos(LA)*math.cos(la)*math.cos(dl))))
    k=1 if c<1e-9 else c/math.sin(c)
    x=6371*k*math.cos(la)*math.sin(dl); y=6371*k*(math.cos(LA)*math.sin(la)-math.sin(LA)*math.cos(la)*math.cos(dl))
    return x*math.cos(TH)+y*math.sin(TH), y*math.cos(TH)-x*math.sin(TH)
Al=json.load(open(sys.argv[2]))
Al=[a for a in Al if a['catalog_class'] not in ('person_enk','lab_leverandor','holding') and a['verification_status']!='rejected']
# The rule of src/services/dental-kart.ts: a company's clinic stands where it is; a sole proprietorship (ENK), whose address
# may be a home, and a clinic without coordinates stand in the middle of the companies' clinics of the postnummer, else of
# the neighbouring ones, else of the place.
enk=lambda a:(a['organisasjonsform'] or '').strip().upper() in ('ENK','')
district=lambda a:(a['postnummer'] or '')[:3]+' '+(a['poststed'] or '').strip().lower()
place_=lambda a:(a['poststed'] or '').strip().lower()
by=[collections.defaultdict(list) for _ in range(3)]
for a in Al:
    if a['lat'] and not enk(a):
        for d,k in zip(by,(a['postnummer'],district(a),place_(a))): d[k].append((a['lat'],a['lng']))
med=lambda L:(float(np.median([p[0] for p in L])),float(np.median([p[1] for p in L])))
pts=[]; miss=0
for a in Al:
    if a['lat'] and not enk(a): p=(a['lat'],a['lng'])
    else:
        near=next((d[k] for d,k in zip(by,(a['postnummer'],district(a),place_(a))) if k in d),None)
        if not near: miss+=1; continue
        p=med(near)
    u,vv=plane(*p); pts.append(((u-A['u0'])/(A['u1']-A['u0'])*W,(A['v1']-vv)/(A['v1']-A['v0'])*H))
print('clinics',len(Al),'points',len(pts),'miss',miss)
np.save('pts.npy',np.array(pts))
