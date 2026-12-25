# The light on the porcelain map, seen straight down, without the shine that moves with the eye (glasur.js adds that).
# As kart.py. usage: python bake.py out/bake.png 710 2048 96 mint bred ; writes z.npy, sd.npy and gold.npy too, for pakk.py
import bpy, sys, math, numpy as np
from scipy import ndimage as nd
out,RW,RH,SPP,VAR=sys.argv[1],int(sys.argv[2]),int(sys.argv[3]),int(sys.argv[4]),(sys.argv[5] if len(sys.argv)>5 else 'lys')
m=np.load('m.npy'); no=np.load('no.npy'); pts=np.load('pts.npy')
H,W=m.shape
# scene units: 1 = 100 km. px -> km 0.9634
PX=(999.767608056186+973.5057230855766)/W/100
land=nd.gaussian_filter(no,0.9)>0.5
sd=nd.distance_transform_edt(land)-nd.distance_transform_edt(~land)
sd=nd.gaussian_filter(sd,0.8)
# glaze: rounded rim, softened mountains
BEV=4.6; BASE=0.15
t=np.clip(sd/BEV,0,1); rim=np.sqrt(np.clip(1-(1-t)**2,0,1))
hs=nd.gaussian_filter(m,2.0)*.75+nd.gaussian_filter(m,5)*.25
relief=hs*5.6/1000/100*10/10
fade=np.clip(sd/9,0,1)
z=np.where(sd>0,BASE*rim+relief*fade,-0.03)
# gold: metaball field of clinics
field=np.zeros((H*2,W*2)); 
xi=np.clip((pts[:,0]*2).round().astype(int),0,W*2-1); yi=np.clip((pts[:,1]*2).round().astype(int),0,H*2-1)
np.add.at(field,(yi,xi),1.0)
cnt=nd.uniform_filter(field,5)*25
f1=nd.gaussian_filter(np.minimum(field,3)**0.6,2.6); f2=nd.gaussian_filter(field**0.8,7)
g=f1*2*math.pi*2.6**2*1.9+f2*2*math.pi*49*0.02
gold=nd.zoom(g,0.5,order=1)
np.save('gold.npy',gold)
def grid(z,step,name,mat,keep=None):
    zz=z[::step,::step]; h,w=zz.shape
    xs=(np.arange(w)*step-W/2)*PX; ys=(np.arange(h)*step-H/2)*PX
    # blender: X east-ish = +v (rows run from v1 downwards => coast side); Y north = u
    # row 0 = v1 (west/coast side). X = across; -v/100 in three => row increasing = +X
    co=np.zeros((h*w,3),np.float32); X,Y=np.meshgrid(xs,ys)
    co[:,0]=Y.ravel(); co[:,1]=X.ravel(); co[:,2]=zz.ravel()
    idx=np.arange(h*w).reshape(h,w)
    q=np.stack([idx[:-1,:-1],idx[1:,:-1],idx[1:,1:],idx[:-1,1:]],-1).reshape(-1,4)
    if keep is not None:
        k=keep[::step,::step]; kk=(k[:-1,:-1]|k[1:,:-1]|k[1:,1:]|k[:-1,1:]).ravel(); q=q[kk]
    me=bpy.data.meshes.new(name); me.vertices.add(len(co)); me.vertices.foreach_set('co',co.ravel())
    me.loops.add(len(q)*4); me.loops.foreach_set('vertex_index',q.ravel().astype(np.int32))
    me.polygons.add(len(q)); me.polygons.foreach_set('loop_start',np.arange(0,len(q)*4,4,dtype=np.int32))
    me.update(calc_edges=True); me.validate()
    me.polygons.foreach_set('use_smooth',np.ones(len(me.polygons),bool))
    o=bpy.data.objects.new(name,me); bpy.context.scene.collection.objects.link(o); me.materials.append(mat); return o
bpy.ops.wm.read_factory_settings(use_empty=True)
S=bpy.context.scene
def mat(name,**k):
    M=bpy.data.materials.new(name); M.use_nodes=True; B=M.node_tree.nodes['Principled BSDF']
    for a,b in k.items(): B.inputs[a.replace('_',' ')].default_value=b
    return M
porselen=mat('porselen',Base_Color=(.93,.935,.92,1),Roughness=.28,Coat_Weight=0.0,Specular_IOR_Level=0.0,Subsurface_Weight=.35,Subsurface_Scale=.06)
gull=mat('gull',Base_Color=(.93,.60,.22,1),Metallic=1.0,Roughness=.20)
P=dict(lys=(.70,.835,.80,1),gronn=(.045,.20,.17,1),mint=(.42,.66,.60,1))[VAR]
bord=mat('bord',Base_Color=P,Roughness=.5,Coat_Weight=.15,Coat_Roughness=.25)
grid(z,1,'norge',porselen,keep=sd>-2)
gz=np.where(gold>0.5,z+0.008+0.02*np.sqrt(np.clip((gold-0.5)/0.7,0,1)),-0.03)
np.save('z.npy',z.astype(np.float32)); np.save('sd.npy',sd.astype(np.float32))
bpy.ops.mesh.primitive_plane_add(size=200); bpy.context.object.data.materials.append(bord); bpy.context.object.is_shadow_catcher=True; S.render.film_transparent=True
def area(loc,rot,size,power,color=(1,1,1)):
    L=bpy.data.lights.new('a','AREA'); L.shape='RECTANGLE'; L.size,L.size_y=size; L.energy=power; L.color=color
    o=bpy.data.objects.new('a',L); o.location=loc; o.rotation_euler=[math.radians(r) for r in rot]; S.collection.objects.link(o); return o
def look(o,to):
    from mathutils import Vector
    o.rotation_euler=(Vector(to)-o.location).to_track_quat('-Z','Y').to_euler()
look(area((-26,10,11),(0,0,0),(9,14),11500,(1,.955,.90)),(0,-2,0))
look(area((-2,16,9),(0,0,0),(16,3),900,(1,.99,.97)),(0,-3,0))
look(area((16,-6,9),(0,0,0),(8,8),500,(.80,.95,.92)),(0,-3,0))
Wd=bpy.data.worlds.new('w'); S.world=Wd; Wd.use_nodes=True; Wd.node_tree.nodes['Background'].inputs[0].default_value=(.74,.90,.86,1); Wd.node_tree.nodes['Background'].inputs[1].default_value={'lys':.42,'mint':.40,'gronn':.38}[VAR]
c=bpy.data.cameras.new('c'); co=bpy.data.objects.new('c',c); S.collection.objects.link(co); S.camera=co
 
V=dict(bred=((1.2,-20.3,17.5),(0.15,-1.55,0),30),hoy=((0.6,-21.5,23.5),(0.0,-.35,0),30))[sys.argv[6] if len(sys.argv)>6 else 'bred']
co.location=(0,0,50); co.rotation_euler=(0,0,0); c.type='ORTHO'; c.sensor_fit='VERTICAL'; c.ortho_scale=W*PX; c.clip_end=200
S.view_settings.exposure=.62
S.render.engine='CYCLES'; S.cycles.device='CPU'; S.cycles.samples=SPP; S.cycles.use_denoising=True; S.cycles.max_bounces=6
S.render.resolution_x,S.render.resolution_y=RW,RH; S.view_settings.view_transform='AgX'; S.view_settings.look='AgX - Medium High Contrast'
S.render.image_settings.color_mode='RGBA'; S.render.filepath=out; bpy.ops.render.render(write_still=True)
