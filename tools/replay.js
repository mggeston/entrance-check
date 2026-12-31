// node tools/replay.js <walk export> 9200 <part 0-3> 6 -> replays every recorded stretch of walking in the old and new version; run all four parts
// hd rows are [time, heading used, accuracy, raw compass, tilt, tilt, alpha]; with the letter in front, accuracy is e[3] and raw compass e[4]
// every recorded stretch of walking, old and new version, all sensors: how far from GPS, and is the direction right
const L=require('./lib.js'),fs=require('fs');const d=JSON.parse(fs.readFileSync(process.argv[2])),P=+process.argv[3],part=+process.argv[4],SEEDS=+process.argv[5]||6;
const seg=[];for(const s of d.sessions){const Ls=[s.free,...s.attempts.map(a=>a.log)],get=k=>Ls.flatMap(l=>(l[k]||[]).map(r=>typeof r==='number'?[r]:r));
 const E=[...get('gps').map(r=>['g',...r]),...get('step').map(r=>['s',...r]),...get('hd').map(r=>['h',...r]),...get('rot').map(r=>['r',...r]),...get('acc').map(r=>['a',...r])].sort((x,y)=>x[1]-y[1]);
 let c=[],last=0;const push=()=>{if(c.filter(e=>e[0]==='s').length>=20)seg.push({id:s.id,area:s.area,ev:c})};for(const e of E){if(e[0]!=='g'&&last&&e[1]-last>8000){push();c=[]}if(e[0]!=='g')last=e[1];c.push(e)}push()}
(async()=>{const S=[L.serve((process.env.OLD||require('path').join(__dirname,'..','..','waychain-old')),P),L.serve((process.env.NEW||require('path').join(__dirname,'..')),P+1)],b=await L.chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
 const ctx=await b.newContext({userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)'});
 for(const [n,g] of seg.entries()){if(n%4!==part)continue;const gp=g.ev.find(e=>e[0]==='g');const area=!gp?g.area:gp[2]>52.7?'porthmadog':gp[3]>0?'ely':'stalbans';const R=[];
  for(const v of [0,1]){const runs=[];for(let k=1;k<=SEEDS;k++){const p=await L.open(ctx,P+v,area);await p.mouse.click(5,5);await p.waitForFunction(()=>Waychain.S.started,null,{timeout:5000});
   runs.push(await p.evaluate(({ev,seed})=>{const W=Waychain;let q=seed*7919+1;Math.random=()=>{q=(q*16807)%2147483647;return q/2147483647};__sim.t=ev[0][1];__sim.on=true;W.PF.P=null;let acc=[0,-6,-7.6],err=null;const gaps=[],hd=[];let st=0;
    for(const e of ev){__sim.to(e[1]);try{if(e[0]==='a'){const m=Math.hypot(e[3],e[4],e[5])||1;acc=[e[3]/m*9.8,e[4]/m*9.8,e[5]/m*9.8]}
     else if(e[0]==='r'){const x=new Event('devicemotion');x.accelerationIncludingGravity={x:acc[0],y:acc[1],z:acc[2]};x.rotationRate={alpha:e[2],beta:e[3],gamma:e[4]};dispatchEvent(x)}
     else if(e[0]==='h'){for(let k=0;k<4;k++){const x=new Event('deviceorientation');Object.assign(x,{beta:e[5],gamma:e[6],alpha:0,webkitCompassHeading:e[4],webkitCompassAccuracy:e[3]});dispatchEvent(x)}}
     else if(e[0]==='s'){W.onStep(e[1]);st++}
     else{W.onGps({coords:{latitude:e[2],longitude:e[3],accuracy:e[4],speed:e[5],heading:e[6]}});if(W.PF.P&&e[4]<=10&&st>5){const m=W.PF.est(),u=W.ll2xy(e[2],e[3]);gaps.push(Math.hypot(m.x-u[0],m.y-u[1]));if(e[5]>=.7&&e[6]>=0)hd.push([Math.abs((W.S.heading-e[6]+540)%360-180),W.S.headAcc>30])}}}catch(x){err=err||x.message}}
    return{gaps,hd,err}},{ev:g.ev,seed:k}));await p.close()}
   const G=runs.flatMap(r=>r.gaps).sort((a,b)=>a-b),H=runs.flatMap(r=>r.hd),q=(A,f)=>A.length?+A[Math.floor(f*(A.length-1))].toFixed(1):null,bad=H.filter(h=>h[1]).map(h=>h[0]).sort((a,b)=>a-b),ok=H.filter(h=>!h[1]).map(h=>h[0]).sort((a,b)=>a-b);
   R.push({gapMed:q(G,.5),gap90:q(G,.9),gapMax:q(G,1),dirBad:q(bad,.5),dirBad90:q(bad,.9),nBad:bad.length/SEEDS,dirOk:q(ok,.5),err:runs.find(r=>r.err)?.err})}
  console.log(new Date(g.ev[0][1]).toISOString().slice(5,19),area,'steps',g.ev.filter(e=>e[0]==='s').length,Math.round((g.ev.at(-1)[1]-g.ev[0][1])/1000)+'s','\n  old',JSON.stringify(R[0]),'\n  new',JSON.stringify(R[1]))}
 await b.close();S.forEach(x=>x.close())})().catch(e=>{console.log(e.message.slice(0,400));process.exit(1)});
