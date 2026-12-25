# The dental mirror of the page for clinics: with the molar of tann.py in it (tann) or empty, for a clinic's card (tom).
# usage: python speil.py tann out/speil.png 900 64 ; python speil.py tom out/speil-stort.png 1200 64 ; then tilnett.py
import bpy, sys, math, numpy as np
from skimage import measure
from mathutils import Vector
SC,out,R,SPP=sys.argv[1],sys.argv[2],int(sys.argv[3]),int(sys.argv[4])
N=.035
def smin(a,b,k): h=np.clip(.5+.5*(b-a)/k,0,1); return b*(1-h)+a*h-k*h*(1-h)
def smax(a,b,k): return -smin(-a,-b,k)
def ell(p,c,r): 
    q=[(p[i]-c[i])/r[i] for i in range(3)]; k0=np.sqrt(sum(x*x for x in q)); k1=np.sqrt(sum((q[i]/r[i])**2 for i in range(3)))+1e-9; return k0*(k0-1)/k1
def cap(p,a,b,ra,rb):
    ba=[b[i]-a[i] for i in range(3)]; pa=[p[i]-a[i] for i in range(3)]; L=sum(x*x for x in ba)
    h=np.clip(sum(pa[i]*ba[i] for i in range(3))/L,0,1); return np.sqrt(sum((pa[i]-ba[i]*h)**2 for i in range(3)))-(ra+(rb-ra)*h)
def chain(p,pts,k=.12):
    d=None
    for (a,ra),(b,rb) in zip(pts,pts[1:]):
        e=cap(p,a,b,ra,rb); d=e if d is None else smin(d,e,k)
    return d
def box(p,c,b,r): 
    q=[np.abs(p[i]-c[i])-b[i]+r for i in range(3)]; return np.sqrt(sum(np.maximum(x,0)**2 for x in q))+np.minimum(np.maximum(q[0],np.maximum(q[1],q[2])),0)-r
CUSP=[(-.52,-.46),(.50,-.48),(-.50,.47),(.52,.46),(.02,.60)]
def crown(p,s=1.0):
    d=ell(p,(0,0,.45),(1.02*s,.96*s,.88*s)); d=smax(d,-(p[2]+.30),.35)
    d=smin(d,ell(p,(0,0,-.10),(.80*s,.74*s,.55*s)),.25)
    d=smax(d,p[2]-1.02,.22)
    for x,y in CUSP: d=smin(d,ell(p,(x*s,y*s,.93),(.40*s,.38*s,.36*s)),.16)
    # fissures
    for a,b in (((-.75,.0),(.75,.02)),((-.08,-.8),(.04,.05)),((.22,.05),(.30,.8)),((-.22,.05),(-.26,.8))):
        d=smax(d,-cap(p,(a[0]*s,a[1]*s,1.17),(b[0]*s,b[1]*s,1.17),.115,.115),.12)
    d=smax(d,-ell(p,(0,0,1.36),(.42*s,.36*s,.40)),.22)
    return d
ROOT=[[((-.42,0,-.15),.44),((-.52,.02,-.9),.36),((-.60,.04,-1.65),.235),((-.50,.05,-2.25),.10)],
      [((.42,0,-.15),.44),((.54,.0,-.9),.36),((.62,.0,-1.6),.23),((.50,-.02,-2.15),.095)]]
def roots(p): 
    d=[chain([p[0],p[1]*.74,p[2]],r) for r in ROOT]; return smin(d[0],d[1],.18)
def pulp(p,g=1):
    d=ell(p,(0,0,.18),(.46*g,.34*g,.27*g))
    for x,y in CUSP[:4]: d=smin(d,cap(p,(x*.5,y*.45,.25),(x*.78,y*.70,.62),.11*g,.03*g),.10)
    for r in ROOT: d=smin(d,chain(p,[(r[0][0],.15*g),(r[1][0],.10*g),(r[2][0],.065*g),(r[3][0],.03*g)],.06),.12)
    return d
def tooth(p): return smin(crown(p),roots(p),.22)
def moved(p,off=(0,0,0),s=1,ry=0):
    x=[(p[i]-off[i])/s for i in range(3)]; c_,s_=math.cos(ry),math.sin(ry)
    return [x[0]*c_-x[2]*s_,x[1],x[0]*s_+x[2]*c_]
def mesh(name,f,lo,hi,m,step=N,scale=1):
    ax=[np.arange(lo[i],hi[i]+step,step,dtype=np.float32) for i in range(3)]; p=np.meshgrid(*ax,indexing='ij')
    v,fc,_,_=measure.marching_cubes(f(p).astype(np.float32),0,spacing=(step,)*3); v+=np.array(lo)
    me=bpy.data.meshes.new(name); me.from_pydata(v.tolist(),[],fc[:,::-1].tolist()); me.polygons.foreach_set('use_smooth',np.ones(len(fc),bool)); me.materials.append(m)
    o=bpy.data.objects.new(name,me); S.collection.objects.link(o)
    md=o.modifiers.new('s','SMOOTH'); md.iterations=3; md.factor=.5; return o
bpy.ops.wm.read_factory_settings(use_empty=True); S=bpy.context.scene
def mat(name,**k):
    M=bpy.data.materials.new(name); M.use_nodes=True; B=M.node_tree.nodes['Principled BSDF']
    for a,b in k.items(): B.inputs[a.replace('_',' ')].default_value=b
    return M
POR=mat('p',Base_Color=(.93,.935,.92,1),Roughness=.28,Coat_Weight=1.,Coat_Roughness=.03,Coat_IOR=1.6,Subsurface_Weight=.4,Subsurface_Scale=.12)
DEN=mat('d',Base_Color=(.86,.80,.66,1),Roughness=.45,Subsurface_Weight=.4,Subsurface_Scale=.10)
GUL=mat('g',Base_Color=(.96,.63,.26,1),Metallic=1.,Roughness=.19)
PUL=mat('pu',Base_Color=(.62,.20,.17,1),Roughness=.5)
GLA=mat('gl',Base_Color=(.90,.985,.96,1),Roughness=.13,Transmission_Weight=1.,IOR=1.22,Coat_Weight=.5,Coat_Roughness=.05)
STA=mat('st',Base_Color=(.72,.78,.78,1),Metallic=1.,Roughness=.16)
def tube(name,pts,r,m,closed=False):
    cu=bpy.data.curves.new(name,'CURVE'); cu.dimensions='3D'; cu.bevel_depth=r; cu.bevel_resolution=6; sp=cu.splines.new('NURBS'); sp.points.add(len(pts)-1)
    for q,a in zip(sp.points,pts): q.co=(*a,1)
    sp.use_cyclic_u=closed; sp.use_endpoint_u=not closed; sp.order_u=3; cu.materials.append(m); o=bpy.data.objects.new(name,cu); S.collection.objects.link(o); return o

# The dental mirror, seen from the front: empty glass for the clinic's card (tom), or with a molar reflected (tann)
from mathutils import Matrix
GLASS=mat('s',Base_Color=(.93,.985,.965,1),Metallic=1.,Roughness=.02)
C=Vector((-.42,0,.62)); Rr=1.62; tilt=Matrix.Rotation(math.radians(9),4,'X')@Matrix.Rotation(math.radians(7),4,'Z')
def lathe(name,prof,m,seg=160,M=Matrix.Identity(4)):
    v=[];f=[]; n=len(prof)
    for i in range(seg):
        t=2*math.pi*i/seg
        for r_,y in prof: v.append(M@Vector((r_*math.cos(t),y,r_*math.sin(t))))
    for i in range(seg):
        for j in range(n-1): a=i*n+j; b_=((i+1)%seg)*n+j; f.append((a,b_,b_+1,a+1))
    me=bpy.data.meshes.new(name); me.from_pydata(v,[],f); me.polygons.foreach_set('use_smooth',[True]*len(f)); me.materials.append(m); o=bpy.data.objects.new(name,me); S.collection.objects.link(o); me.update(); return o
W=Matrix.Translation(C)@tilt
rim=[(Rr-.02,-.055)]+[(Rr+.045+.06*math.cos(a),.02+.085*math.sin(a)) for a in np.linspace(-1.9,1.9,22)]+[(Rr-.02,.12),(0.001,.14)]
lathe('rim',rim,STA,M=W); lathe('glass',[(0.0005,-.03),(Rr-.075,-.03),(Rr-.07,-.03),(Rr-.0,-.052)],GLASS,M=W)
d=Vector((math.cos(-.80),0,math.sin(-.80)))
p0=W@(d*(Rr+.05)+Vector((0,.05,0))); p1=p0+d*.35+Vector((0,.10,0)); p2=p0+d*.75+Vector((0,-.05,0)); far=p0+d*4.2+Vector((0,-1.0,0))
tube('neck',[p0-d*.12,p0,p1,p2,p2+(far-p2)*.12],.052,STA)
def along(name,a,b,prof,m):
    z=(b-a); L_=z.length; q=Vector((0,1,0)).rotation_difference(z.normalized()).to_matrix().to_4x4()
    return lathe(name,[(r_,y*L_) for r_,y in prof],m,64,Matrix.Translation(a)@q)
h0=p2+(far-p2)*.10
G=[]; y=0.0
for k in range(26):
    y0=.03+k*.0125; G+=[(.112,y0),(.128,y0+.003),(.128,y0+.0085),(.112,y0+.0115)]
along('grip',h0,far,[(.05,0),(.085,.012),(.112,.026)]+G+[(.112,.37)],GUL)
along('shaft',h0,far,[(.112,.37),(.128,.375),(.128,.385),(.105,.39),(.105,1)],STA)
if SC=='tann':
    o=mesh('t',tooth,L3 if 'L3' in globals() else (-1.3,-1.2,-2.5),(1.3,1.2,1.5),POR); o.scale=(.62,)*3; o.location=(.34,-3.3,-.36); o.rotation_euler=(0,0,math.radians(35)); o.visible_camera=False
bpy.ops.mesh.primitive_plane_add(size=60,location=(0,1.5,0),rotation=(math.radians(90),0,0)); g=bpy.context.object; g.is_shadow_catcher=True; g.visible_glossy=False; S.render.film_transparent=True
cam=((0,-15,0),(0,0,0),20)
def area(loc,to,size,power,color):
    L=bpy.data.lights.new('a','AREA'); L.shape='RECTANGLE'; L.size,L.size_y=size; L.energy=power; L.color=color
    o=bpy.data.objects.new('a',L); o.location=loc; o.rotation_euler=(Vector(to)-o.location).to_track_quat('-Z','Y').to_euler(); S.collection.objects.link(o)
area((-6,-7,7),(0,0,0),(3.5,5),1100,(1,.955,.90)); area((7,-5,2),(0,0,0),(1.2,7),300,(.80,.95,.92)); area((0,-4,9),(0,0,0),(6,4),260,(1,.98,.95))
# what the glass sees: a pale wall, lighter at the top left, only for reflections
bpy.ops.mesh.primitive_plane_add(size=34,location=(4,-24,-6),rotation=(math.radians(90),0,0)); wl=bpy.context.object; wm=bpy.data.materials.new('wl'); wm.use_nodes=True; nt=wm.node_tree; nt.nodes.clear()
tc=nt.nodes.new('ShaderNodeTexCoord'); mp=nt.nodes.new('ShaderNodeMapping'); mp.inputs['Rotation'].default_value=(0,0,math.radians(62)); gr=nt.nodes.new('ShaderNodeTexGradient'); rp=nt.nodes.new('ShaderNodeValToRGB'); em=nt.nodes.new('ShaderNodeEmission'); em.inputs[1].default_value=1.5; ou=nt.nodes.new('ShaderNodeOutputMaterial')
e=rp.color_ramp.elements; e[0].position=.40; e[0].color=(.40,.62,.55,1); e[1].position=.585; e[1].color=(.95,.985,.97,1); x=e.new(.47); x.color=(.66,.82,.77,1)
nt.links.new(tc.outputs['Generated'],mp.inputs[0]); nt.links.new(mp.outputs[0],gr.inputs[0]); nt.links.new(gr.outputs[0],rp.inputs[0]); nt.links.new(rp.outputs[0],em.inputs[0]); nt.links.new(em.outputs[0],ou.inputs[0])
wl.data.materials.append(wm); wl.visible_camera=False; wl.visible_diffuse=False; wl.visible_shadow=False
Wd=bpy.data.worlds.new('w'); S.world=Wd; Wd.use_nodes=True; 
wt=Wd.node_tree; t_=wt.nodes.new('ShaderNodeTexCoord'); sx=wt.nodes.new('ShaderNodeSeparateXYZ'); rr=wt.nodes.new('ShaderNodeValToRGB'); wt.links.new(t_.outputs['Generated'],sx.inputs[0]); wt.links.new(sx.outputs[2],rr.inputs[0]); wt.links.new(rr.outputs[0],wt.nodes['Background'].inputs[0])
q_=rr.color_ramp.elements; q_[0].position=0; q_[0].color=(.05,.16,.14,1); q_[1].position=.55; q_[1].color=(.78,.93,.89,1); Wd.node_tree.nodes['Background'].inputs[1].default_value=.62
c=bpy.data.cameras.new('c'); co=bpy.data.objects.new('c',c); S.collection.objects.link(co); S.camera=co; co.location=cam[0]; co.rotation_euler=(Vector(cam[1])-co.location).to_track_quat('-Z','Y').to_euler(); c.angle=math.radians(cam[2])
S.render.engine='CYCLES'; S.cycles.samples=SPP; S.cycles.use_denoising=True; S.cycles.max_bounces=8; S.cycles.transmission_bounces=8
S.render.resolution_x=S.render.resolution_y=R; S.view_settings.view_transform='AgX'; S.view_settings.look='AgX - Medium High Contrast'; S.view_settings.exposure=.5
S.render.image_settings.color_mode='RGBA'; S.render.filepath=out; bpy.ops.render.render(write_still=True)
