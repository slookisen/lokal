# One porcelain molar, seven scenes: the part each specialist treats is gold. SDF on a grid -> marching cubes -> Cycles.
# usage: python tann.py <specialty's slug> serie/<slug>-NN.png 640 22 <NN/19> .036, for NN 00 to 19; then tilnett.py
import bpy, sys, math, numpy as np
from skimage import measure
from mathutils import Vector
SC,out,R,SPP=sys.argv[1],sys.argv[2],int(sys.argv[3]),int(sys.argv[4]); T=float(sys.argv[5]) if len(sys.argv)>5 else 1.0
N=float(sys.argv[6]) if len(sys.argv)>6 else .035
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
    q=f(p).astype(np.float32)
    if q.min()>=0: return None   # nothing there yet: the first gold in the canal
    v,fc,_,_=measure.marching_cubes(q,0,spacing=(step,)*3); v+=np.array(lo)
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
STA=mat('st',Base_Color=(.80,.84,.84,1),Metallic=1.,Roughness=.16)
def tube(name,pts,r,m,closed=False):
    cu=bpy.data.curves.new(name,'CURVE'); cu.dimensions='3D'; cu.bevel_depth=r; cu.bevel_resolution=6; sp=cu.splines.new('NURBS'); sp.points.add(len(pts)-1)
    for q,a in zip(sp.points,pts): q.co=(*a,1)
    sp.use_cyclic_u=closed; sp.use_endpoint_u=not closed; sp.order_u=3; cu.materials.append(m); o=bpy.data.objects.new(name,cu); S.collection.objects.link(o); return o
TURN=0
L3,H3=(-1.3,-1.2,-2.5),(1.3,1.2,1.5)
cam=((3.3,-8.4,2.5),(0,0,-.35),29)
TMP=1-T; ez=TMP*TMP*(3-2*TMP)
if SC=='endodonti':
    TURN=-38
    mesh('t',lambda p:smax(tooth(p),-p[1],.03),L3,H3,POR)
    mesh('de',lambda p:smax(tooth(p)+.17,-p[1]-.004,.01),L3,H3,DEN)
    fill=.75-3.1*(1-ez)          # the canal is filled from the top and down to the tip
    mesh('hu',lambda p:smax(pulp(p,1.02),-p[1]-.010,.01),L3,H3,PUL,step=N*.6)
    if ez<.97: mesh('pu',lambda p:smax(pulp(p,1.14),-(p[2]-fill),.05),L3,H3,GUL,step=N*.55)
elif SC=='periodonti':
    TURN=-70
    mesh('t',tooth,L3,H3,POR)
    def gum(p):
        th=np.arctan2(p[1],p[0]); top=-.36+.10*np.cos(2*th)-1.05*ez
        d=np.abs(tooth(p)-.12)-.10; return smax(smax(d,p[2]-top,.16),-(p[2]+1.72),.12)
    mesh('gu',gum,(-1.5,-1.4,-2.1),(1.5,1.4,.3),GUL)
elif SC=='kjeveortopedi':
    cam=((1.6,-10.6,1.9),(0,.1,-.28),27); TURN=-22
    xs=[-1.92,-.98,0,.98,1.92]; rot=[.20,-.16,.13,-.19,.17]; dy=[.40,-.30,.36,-.32,.30]; dz=[-.10,.16,-.08,.13,-.11]; k=max(ez,.0)
    def front(p):
        w=ell(p,(0,0,.1),(.50,.30,.95)); w=smax(w,p[2]-.90,.14); return smin(w,chain(p,[((0,.02,-.4),.33),((0,.05,-1.1),.22),((0,.08,-1.75),.09)]),.2)
    P=[]
    for i,x in enumerate(xs):
        q=(x,.060*x*x+dy[i]*k,dz[i]*k); r=rot[i]*k; P.append((q,r))
        mesh('t%d'%i,lambda p,q=q,r=r:front(moved(p,q,1,r)),(x-1.0,q[1]-.6,-2.1),(x+1.0,q[1]+.6,1.35),POR)
        mesh('b%d'%i,lambda p,q=q,r=r:smax(box(moved(p,q,1,r),(0,-.335,.16),(.18,.075,.17),.04),-box(moved(p,q,1,r),(0,-.42,.16),(.4,.055,.04),.01),.012),(x-.45,q[1]-.6,q[2]-.25),(x+.45,q[1]-.1,q[2]+.6),GUL,step=N*.42)
    at=[(q[0]+.16*math.sin(r)*1.0,q[1]-.395,q[2]+.16) for q,r in P]
    tube('wire',[(at[0][0]-.42,at[0][1]+.10,at[0][2])]+[p for a_ in at for p in ((a_[0]-.14,a_[1],a_[2]),(a_[0]+.14,a_[1],a_[2]))]+[(at[-1][0]+.42,at[-1][1]+.10,at[-1][2])],.027,GUL)
elif SC=='oral-kirurgi-og-oral-medisin':
    cam=((2.6,-10.4,2.6),(.30,0,-.62),31.5); TURN=-30
    A=((-1.28,0,.02),.86); B=((1.28+.55*(1-ez)*.0+.0,0,-.98+1.30*(1-ez)),.74); ry=-1.18+.62*(1-ez)
    mesh('t',lambda p:tooth(moved(p,*A)),(-2.4,-1.1,-2.2),(-.1,1.1,1.2),POR)
    mesh('v',lambda p:tooth(moved(p,B[0],B[1],ry)),(-.6,-1.1,-2.6),(3.4,1.1,2.0),GUL)
    hole=lambda p:tooth(moved(p,(1.28,0,-.98),.74,-1.18))
    mesh('k',lambda p:smax(box(p,(.28,0,-1.42),(2.80,1.0,.98),.55),-smin(tooth(moved(p,*A)),hole(p),.02)+.025,.05),(-2.7,-1.1,-2.5),(3.2,1.1,-.3),GLA)
elif SC=='pedodonti':
    cam=((2.6,-8.9,2.2),(.05,0,-.40),30); TURN=-60
    l=.40*(1-ez); 
    mesh('m',lambda p:smin(crown(moved(p,(0,0,.60+l),.68)),np.minimum(cap(p,(-.30,0,.42+l),(-.60,0,-.42+l),.27,.10),cap(p,(.30,0,.42+l),(.60,0,-.42+l),.27,.10)),.16),(-1.1,-1,-.8),(1.1,1,2.1),GUL)
    d=-1.62+.20*(1-ez)
    mesh('v',lambda p:smin(crown(moved(p,(0,0,d),.84)),ell(p,(0,0,d-.42),(.60,.52,.62)),.3),(-1.2,-1.1,-2.75),(1.2,1.1,-.2),POR)
elif SC=='oral-protetikk':
    lift=.58+.66*ez; TURN=-70
    mesh('t',lambda p:smin(smax(crown(p,.80),p[2]-.62,.16),roots(p),.2),L3,H3,POR)
    mesh('k',lambda p:smax(smax(crown(moved(p,(0,0,lift))),-(p[2]-lift+.18),.05),-crown(moved(p,(0,0,lift-.07)),.76),.03),(-1.3,-1.2,-.3),(1.3,1.2,2.9),GUL)
    cam=((3.0,-9.4,2.6),(0,0,.02),32)
elif SC=='kjeve-og-ansiktsradiologi':
    TURN=-60
    mesh('t',tooth,L3,H3,GLA); mesh('pu',lambda p:pulp(p,.95),L3,H3,POR,step=N*.6)
    zr=.42-2.1*ez
    tube('ring',[(1.62*math.cos(a),1.62*math.sin(a),zr) for a in np.linspace(0,2*math.pi,48,endpoint=False)],.045,GUL,True)
    cam=((3.0,-9.0,3.1),(0,0,-.4),30)
if ez>0:
    E=bpy.data.objects.new('e',None); S.collection.objects.link(E); E.rotation_euler=(0,0,math.radians(TURN*ez))
    for o in list(S.collection.objects):
        if o is not E: o.parent=E
bpy.ops.mesh.primitive_plane_add(size=60,location=(0,0,-2.62)); g=bpy.context.object; g.is_shadow_catcher=True; S.render.film_transparent=True
def area(loc,to,size,power,color):
    L=bpy.data.lights.new('a','AREA'); L.shape='RECTANGLE'; L.size,L.size_y=size; L.energy=power; L.color=color
    o=bpy.data.objects.new('a',L); o.location=loc; o.rotation_euler=(Vector(to)-o.location).to_track_quat('-Z','Y').to_euler(); S.collection.objects.link(o)
area((-7,-4,7),(0,0,0),(3.5,5),1150,(1,.955,.90)); area((6,-3,3),(0,0,0),(1.2,6),260,(.80,.95,.92)); area((0,6,6),(0,0,0),(8,1.5),420,(1,1,1)); area((0,-2,9),(0,0,0),(6,6),240,(1,.98,.95))
Wd=bpy.data.worlds.new('w'); S.world=Wd; Wd.use_nodes=True; Wd.node_tree.nodes['Background'].inputs[0].default_value=(.74,.90,.86,1); Wd.node_tree.nodes['Background'].inputs[1].default_value=.42
c=bpy.data.cameras.new('c'); co=bpy.data.objects.new('c',c); S.collection.objects.link(co); S.camera=co; co.location=cam[0]; co.rotation_euler=(Vector(cam[1])-co.location).to_track_quat('-Z','Y').to_euler(); c.angle=math.radians(cam[2])
S.render.engine='CYCLES'; S.cycles.samples=SPP; S.cycles.use_denoising=True; S.cycles.max_bounces=8; S.cycles.transmission_bounces=8
S.render.resolution_x=S.render.resolution_y=R; S.view_settings.view_transform='AgX'; S.view_settings.look='AgX - Medium High Contrast'; S.view_settings.exposure=.5
S.render.image_settings.color_mode='RGBA'; S.render.filepath=out; bpy.ops.render.render(write_still=True)
