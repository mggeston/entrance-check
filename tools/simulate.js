// node tools/simulate.js 9800 <part 0-3> -> made-up walks along real routes, so the true position is known; compares old and new under compass faults
const L=require('./lib.js');const P=+process.argv[2],part=+process.argv[3],N=4;
// err: compass error, warn: accuracy reported during it, from/len: seconds, gyro/gps switches
const SC=[['no fault',{}],['off 60, warned',{err:60,warn:89}],['off 30, warned',{err:30,warn:50}],['off 120, warned',{err:120,warn:89}],['false warning, compass right',{err:0,warn:89}],['off 60, no gyroscope',{err:60,warn:89,nogyro:1}],
['off 60, GPS gives no direction',{err:60,warn:89,nocourse:1}],['off 60 from the start',{err:60,warn:89,from:0}],['off 60, whole walk',{err:60,warn:89,from:0,len:999}],['warning comes and goes',{err:60,warn:89,flap:1}],['phone held 40 to the side',{err:60,warn:89,side:40}],
['off 60, warned 3 s late',{err:60,warn:89,late:3}],['off 60, NOT warned',{err:60,warn:10}],['Android, no warning exists',{err:60,warn:null,android:1}],['poor GPS, off 60',{err:60,warn:89,noise:9}],['stops 15 s, off 60',{err:60,warn:89,stop:1}]];
const towns=['ely','stalbans','berkhamsted','oxford_centre'];
(async()=>{const srv=[L.serve((process.env.OLD||require('path').join(__dirname,'..','..','waychain-old')),P),L.serve((process.env.NEW||require('path').join(__dirname,'..')),P+1)],b=await L.chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
const ios=await b.newContext({userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)'}),and=await b.newContext({userAgent:'Mozilla/5.0 (Linux; Android 15; Pixel 9)'});
for(const [i,[name,o]] of SC.entries()){if(i%N!==part)continue;const out=[[],[]];
 for(let k=0;k<6;k++)await Promise.all([0,1].map(async v=>{const p=await L.open(o.android?and:ios,P+v,towns[k%4]);await p.mouse.click(5,5);await p.waitForFunction(()=>Waychain.S.started,null,{timeout:8000});
  out[v].push(await p.evaluate(({o,k})=>{const W=Waychain,NW=W.NW;let q=k*7919+11;const rnd=()=>(q=q*16807%2147483647)/2147483647,g=()=>Math.sqrt(-2*Math.log(rnd()+1e-9))*Math.cos(6.283*rnd());Math.random=rnd;
   const D=W.doorsList().filter(d=>d.x>NW.x0+50&&d.x<NW.x0+NW.w-50&&d.y>NW.y0+50&&d.y<NW.y0+NW.h-50);let R=null,tot=0;
   for(let n=0;n<400&&!R;n++){const d=D[Math.floor(rnd()*D.length)],an=rnd()*6.283,r=170+rnd()*60,x=W.planRoute(d,d.x+r*Math.sin(an),d.y+r*Math.cos(an));if(!x)continue;const s1=x.stages.length?Math.max(...x.stages.map(z=>z.s1||0)):0;let s=0,a=x.at(0);tot=0;while(s<600){const c=x.at(s+1);if(Math.hypot(c[0]-a[0],c[1]-a[1])<.05)break;a=c;s++}if(s>=150)R=x,tot=s}
   if(!R)return{err:'no route'};
   const S0=__sim.t=1.7988e12;__sim.on=true;W.PF.P=null;const nd=a=>(a+540)%360-180,brg=s=>{const a=R.at(Math.max(0,s-1)),c=R.at(s+1.5);return(Math.atan2(c[0]-a[0],c[1]-a[1])*57.29578+360)%360};
   const from=(o.from??25)*1e3,len=(o.len||45)*1e3;let s=0,h=brg(0),nx=0,ny=0,next=0,lastG=0,yb=0;const sd=(o.noise||4),kx=W.ll2xy;const o0=kx(52,0),o1=kx(52.001,.001),la=v=>52+(v[1]-o0[1])/(o1[1]-o0[1])*.001,lo=v=>(v[0]-o0[0])/(o1[0]-o0[0])*.001;
   const G=[],H=[],HA=[];let T=0,err=null;const bias=g()*.3,max=Math.min(tot-2,150);
   for(T=0;s<max&&T<240e3;T+=20){__sim.to(S0+T);const inn=T>=from&&T<from+len,stop=o.stop&&T>40e3&&T<55e3;
    try{if(!stop)s+=1.25*.02;const nh=brg(s);let dh=nd(nh-h);dh=Math.max(-3,Math.min(3,dh));h=(h+dh+360)%360;const w=dh/.02+bias+g()*4;
     if(!o.nogyro){const x=new Event('devicemotion'),m=9.68,a=o.android?[0,6,7.6]:[0,-6,-7.6];x.accelerationIncludingGravity={x:a[0],y:a[1],z:a[2]};const c=a.map(z=>(o.android?-1:1)*w*z/m);x.rotationRate=o.android?{beta:c[0],gamma:c[1],alpha:c[2]}:{alpha:c[0],beta:c[1],gamma:c[2]};dispatchEvent(x)}
     if(T%60===0){const ramp=inn?Math.min(1,(T-from)/4000):0,warned=inn&&T>=from+(o.late||0)*1e3&&!(o.flap&&T%5000<2000);const c=(h+(o.side||0)+(o.err||0)*ramp*1+g()*3+720)%360||0;for(let j=0;j<2;j++){const x=new Event('deviceorientation');Object.assign(x,{beta:38,gamma:0,alpha:0,webkitCompassHeading:isNaN(c)?h:c,webkitCompassAccuracy:o.warn===null?null:warned?o.warn:10});dispatchEvent(x)}}
     if(!stop&&T>=next){W.onStep(S0+T);next=T+560}
     if(T%1000===0){nx=.9*nx+g()*sd*.44/1.41;ny=.9*ny+g()*sd*.44/1.41;const u=R.at(s),v=[u[0]+nx,u[1]+ny];W.onGps({coords:{latitude:la(v),longitude:lo(v),accuracy:sd,speed:stop?0:1.25+g()*.1,heading:o.nocourse||stop?null:(h+g()*8+360)%360}});
      if(W.PF.P&&T>8000){const e=W.PF.est();G.push(Math.hypot(e.x-u[0],e.y-u[1]));const de=Math.abs(nd(W.S.heading-h-(o.side||0)));(inn?H:HA).push(de)}}
    }catch(x){err=err||x.message}}return{G,H,HA,err}},{o,k}));await p.close()}));
 const q=(A,f)=>{A=A.slice().sort((a,b)=>a-b);return A.length?A[Math.floor(f*(A.length-1))].toFixed(1):'-'};
 console.log(name.padEnd(34),out.map((r,v)=>{const f=k=>r.flatMap(x=>x[k]||[]);return(v?'| new ':'old ')+`pos med ${q(f('G'),.5)} 90% ${q(f('G'),.9)} max ${q(f('G'),1)} dir fault ${q(f('H'),.5)}/${q(f('H'),.9)} dir other ${q(f('HA'),.5)}/${q(f('HA'),.9)}${r.some(x=>x.err)?' ERR '+r.find(x=>x.err).err:''}`}).join(' '))}
await b.close();srv.forEach(x=>x.close())})().catch(e=>{console.log(e.message.slice(0,400));process.exit(1)});
