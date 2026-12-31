# run after roads_download.py, in the same folder -> writes the roads into guide_data*.json
import json,os
R=os.path.join(os.path.dirname(os.path.abspath(__file__)),'..','');O=json.load(open('overture.json'))
ROAD={'motorway','trunk','primary','secondary','tertiary','residential','unclassified','living_street'}
def walkbox(f):
    try: s=open(R+f.replace('guide_data','walk') if f!='guide_data.json' else R+'walk_stalbans.json').read()
    except FileNotFoundError: return None
    w=json.loads(s);return w['x0']-30,w['y0']-30,w['x0']+w['w']+30,w['y0']+w['h']+30
for f in O:
    b=walkbox(f)
    if not b: print(f,'no walking map: skipped');continue
    raw=open(R+f).read();g=json.loads(raw);o=g['origin'];out=[]
    for s in O[f]:
        k=s['class']
        if not(k in ROAD or (s['name'] and k=='service')):continue
        P=[[round((a-o['lon'])*o['kx'],1),round((c-o['lat'])*o['ky'],1)] for a,c in s['ll']]
        if max(p[0] for p in P)<b[0] or min(p[0] for p in P)>b[2] or max(p[1] for p in P)<b[1] or min(p[1] for p in P)>b[3]:continue
        out.append({'name':s['name'],'kind':k,'pts':P})
    out.sort(key=lambda w:(w['name'] or '~',w['pts'][0]))
    g['roads']=out;lic='; roads: Overture Maps Foundation 2026-12-16'
    if 'Overture' not in g['licence']:g['licence']+=lic
    sep=(',',':') if '": ' not in raw[:300] else (', ',': ')
    t=json.dumps(g,ensure_ascii='\\u' in raw,separators=sep);open(R+f,'w').write(t)
    old={w['name'] for w in g['streets']};n={w['name'] for w in out if w['name']}
    print(f,len(out),'roads,',len(n),'names,',len(n-old),'new; size',len(raw)//1000,'->',len(t)//1000,'KB')
