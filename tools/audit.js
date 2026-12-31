// node tools/audit.js 8801 ely,stalbans 20000  -> checks every road crossing on many routes: is the name right, do the ticks point over it
const fs=require('fs'),{chromium}=require('playwright'),L=require('./lib.js');const port=+process.argv[2],areas=process.argv[3].split(','),ms=+process.argv[4]||40000,root=process.env.NEW||require('path').join(__dirname,'..');
(async()=>{const srv=L.serve(root,port),b=await chromium.launch();
 for(const ar of areas){const p=await (async()=>{const ctx={newPage:async()=>{const q=await b.newPage();const g=q.route.bind(q);q.route=async(...a)=>{await g(...a);await g(/waychain\.js/,r=>{let s=fs.readFileSync(root+'/waychain.js','utf8');s=s.replace('window.Waychain = {','window.Waychain = { _t: { overInfo, set: g => { G = g; } }, ');r.fulfill({contentType:'text/javascript',body:s})})};return q}};return L.open(ctx,port,ar)})().catch(e=>{console.log(ar,'LOAD FAILED',e.message.slice(0,80));return null});if(!p)continue;
 const r=await p.evaluate(({ms})=>{const W=Waychain;let q=99991;const rnd=()=>(q=q*16807%2147483647)/2147483647;const N=W.NW,D=W.doorsList().filter(d=>d.x>N.x0&&d.x<N.x0+N.w&&d.y>N.y0&&d.y<N.y0+N.h),t0=performance.now();
  const s3=(p,q,r)=>(q[0]-p[0])*(r[1]-p[1])-(q[1]-p[1])*(r[0]-p[0]),X=(a,b,c,d)=>s3(a,b,c)*s3(a,b,d)<0&&s3(c,d,a)*s3(c,d,b)<0,B=(a,b)=>Math.atan2(b[0]-a[0],b[1]-a[1])*180/Math.PI,dif=(a,b)=>Math.abs((a-b+540)%360-180);
  const seen=new Map();let routes=0;
  for(let k=0;k<5000&&performance.now()-t0<ms;k++){const d=D[k%D.length],an=rnd()*6.283,rr=60+rnd()*340,x=d.x+rr*Math.sin(an),y=d.y+rr*Math.cos(an);const R=W.planRoute(d,x,y);if(!R)continue;routes++;W._t.set({active:false,R,door:d});
   for(const z of R.stages)if(z.kind==='cross'){const m=R.at((z.s0+z.s1)/2),way=B(R.at(z.s0-.5),R.at(z.s1+.5)),key=Math.round(m[0]/4)+','+Math.round(m[1]/4)+','+Math.round(((way+360)%180)/45)%4;if(seen.has(key))continue;
    const hits={};for(let s=z.s0-2;s<z.s1+2;s+=1){const p=R.at(s),u=R.at(s+1);W.GD.roads.forEach(w=>{const nm=w.name||'(unnamed)';for(let i=1;i<w.pts.length;i++)if(X(p,u,w.pts[i-1],w.pts[i]))hits[nm]=w.kind})}
    const o=W._t.overInfo(z);let big=0,n=0;for(let s=z.s0;s<=z.s1;s+=.5){const c=R.at(s);n++;if(W.cellAt(...c)===3)big++}
    seen.set(key,{at:m.map(Math.round),way:Math.round((way+360)%360),road:z.road,side:!!z.side,c:z.crossing&&z.crossing.kind,off:Math.round(dif(o.across,way)),then:o.then,hits,big:+(big/n).toFixed(1),len:+(z.s1-z.s0).toFixed(0)})}}
  const V=[...seen.values()],H=v=>Object.keys(v.hits);
  return{routes,all:V.length,side:V.filter(v=>v.side).length,noName:V.filter(v=>!v.road).length,wrongName:V.filter(v=>v.road&&H(v).length&&!H(v).includes(v.road)),sideButMain:V.filter(v=>v.side&&(v.big>.5||Object.values(v.hits).some(k=>/^(trunk|primary|secondary|tertiary)/.test(k)))),ticksOff:V.filter(v=>v.off>50),V}},{ms});
 fs.writeFileSync(require('os').tmpdir()+'/audit_'+ar+'.json',JSON.stringify(r.V));delete r.V;
 const c=k=>r[k].length+' '+JSON.stringify(r[k].slice(0,5));console.log(`\n## ${ar}: ${r.routes} routes, ${r.all} different crossings, side ${r.side}, no name ${r.noName}\n wrong name ${c('wrongName')}\n side but main ${c('sideButMain')}\n TICKS >50 deg off ${c('ticksOff')}`);await p.close()}
 await b.close();srv.close()})().catch(e=>{console.log(e.message.slice(0,500));process.exit(1)});
