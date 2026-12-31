# python3 tools/doors.py <walk export> [...]  -> at every door confirmed with "I'm at the door" while guiding: how far out GPS and the app were just before the press.
# Prints door names and dates, so keep the output out of this repository.
import json, sys, math, datetime, statistics as st
T = lambda x: int(datetime.datetime.fromisoformat(x.replace('Z', '+00:00')).timestamp() * 1000)
rows, seen = [], set()
for path in sys.argv[1:]:
    for s in json.load(open(path))['sessions']:
        L = [s['free']] + [a['log'] for a in s['attempts']]
        get = lambda k: sorted((r for l in L for r in l.get(k, [])), key=lambda r: r[0])
        G, E = get('gps'), get('est')
        for a in s['attempts']:
            r = a.get('result') or {}
            if r.get('outcome') != 'user_at_door' or not r.get('same_as_target') or a['id'] in seen: continue
            seen.add(a['id']); t, o, d = T(r['t']), a['origin'], a['door']
            xy = lambda lat, lon: ((lon - o['lon']) * o['kx'], (lat - o['lat']) * o['ky'])
            door = xy(d['lat'], d['lon']); g = [x for x in G if t - 6000 <= x[0] <= t]; e = [x for x in E if t - 20000 <= x[0] < t - 100]
            if not g or not e: print('no GPS or position near the press:', d['name']); continue
            p = [xy(x[1], x[2]) for x in g]; m = (st.mean(q[0] for q in p), st.mean(q[1] for q in p))
            rows.append((math.dist(m, door), math.dist(e[-1][1:3], door), g[-1][3]))
            print(f"{r['t'][:16]}  {a['build']:<10} {d['name'][:28]:<28} GPS {rows[-1][0]:5.1f} m out (claims {rows[-1][2]:.0f})   app {rows[-1][1]:5.1f} m out   steadily wrong: {'YES' if rows[-1][0] > 1.2 * rows[-1][2] and rows[-1][2] <= 8 else 'no'}")
if rows:
    print(f"\n{len(rows)} doors. Typical: GPS {st.median(r[0] for r in rows):.1f} m, app {st.median(r[1] for r in rows):.1f} m. GPS nearer than the app at {sum(r[0] < r[1] for r in rows)}. GPS more than 1.2 x its claimed accuracy out, while claiming 8 m or better: {sum(r[0] > 1.2 * r[2] and r[2] <= 8 for r in rows)}.")
    print('Mapped doors can be a few metres out themselves.')
