# pip install pyarrow; python3 tools/roads_download.py -> overture.json in the current folder (use a folder outside the repository)
import pyarrow.fs as fs, pyarrow.parquet as pq, pyarrow.compute as pc, pyarrow as pa, json, glob, os, sys, time, struct
from concurrent.futures import ThreadPoolExecutor
R=os.path.join(os.path.dirname(os.path.abspath(__file__)),'..',''); T={}
for f in sorted(glob.glob(R+'guide_data*.json')):
    g=json.load(open(f));o=g['origin'];P=[(d['x'],d['y']) for d in g['doors'].values()]+[(j['x'],j['y']) for j in g['corners']]
    # stay with the area the app has data for
    xs=sorted(p[0] for p in P);ys=sorted(p[1] for p in P);m=150
    T[f.split('/')[-1]]=[o['lon']+(xs[0]-m)/o['kx'],o['lat']+(ys[0]-m)/o['ky'],o['lon']+(xs[-1]+m)/o['kx'],o['lat']+(ys[-1]+m)/o['ky']]
s3=fs.S3FileSystem(anonymous=True,region='us-west-2',request_timeout=20,connect_timeout=10)
base='overturemaps-us-west-2/release/2026-12-16.0/theme=transportation/type=segment'
files=[i.path for i in s3.get_file_info(fs.FileSelector(base)) if i.path.endswith('.parquet')]
t0=time.time()
def scan(p):
    f=pq.ParquetFile(s3.open_input_file(p));md=f.metadata;ix={md.schema.column(i).path:i for i in range(md.num_columns)};hit=[]
    for r in range(md.num_row_groups):
        g=md.row_group(r);s=lambda n:g.column(ix['bbox.'+n]).statistics
        for t,(a,b,c,d) in T.items():
            if s('xmin').min<=c and s('xmax').max>=a and s('ymin').min<=d and s('ymax').max>=b: hit.append((r,t))
    return p,f,hit
with ThreadPoolExecutor(24) as ex: H=[h for h in ex.map(scan,files) if h[2]]
print('scanned',len(files),'files in',round(time.time()-t0),'s; groups',sum(len({r for r,_ in h[2]}) for h in H),flush=True)
def load(a):
    p,f,r,ts=a;f=pq.ParquetFile(s3.open_input_file(p));t=f.read_row_group(r,columns=['id','subtype','class','names','geometry','bbox']);out=[]
    b=t['bbox'].combine_chunks()
    for n in ts:
        x0,y0,x1,y1=T[n];k=pc.and_(pc.and_(pc.less_equal(b.field('xmin'),x1),pc.greater_equal(b.field('xmax'),x0)),pc.and_(pc.less_equal(b.field('ymin'),y1),pc.greater_equal(b.field('ymax'),y0)))
        for w in t.filter(k).to_pylist():
            if w['subtype']!='road':continue
            q=w['geometry'];e='<' if q[0] else '>';c=struct.unpack(e+'I',q[5:9])[0];v=struct.unpack(e+'%dd'%(2*c),q[9:9+16*c]);nm=(w['names'] or {})
            out.append((n,{'id':w['id'],'class':w['class'],'name':nm.get('primary'),'common':nm.get('common'),'ll':[(round(v[i],7),round(v[i+1],7)) for i in range(0,2*c,2)]}))
    return out
jobs=[(p,f,r,{t for q,t in h if q==r}) for p,f,h in H for r in {r for r,_ in h}]
res={t:[] for t in T}
with ThreadPoolExecutor(8) as ex:
    for o in ex.map(load,jobs):
        for n,w in o: res[n].append(w)
json.dump(res,open('overture.json','w'))
for t in res: print(t,len(res[t]),'segments',sum(bool(w['name']) for w in res[t]),'named')
print(round(time.time()-t0),'s')
