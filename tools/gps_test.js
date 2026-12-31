// node tools/gps_test.js 9900 <part 0-2>  -> the same simulated walks in the old and new version, with GPS right and GPS wrong; mean error from the true position in metres.
// 'change' below zero means the new version is better; +/- is about two standard errors. About 4 minutes a part.
const L=require('./lib.js');const P=+process.argv[2],part=+process.argv[3],N=3;
// err: compass error, warn: accuracy reported during it, from/len: seconds, gyro/gps switches
const SC=[['normal walk',{}],['short steps + shuffling',{v:1.02,stop:1,shuf:1}],['long steps',{v:1.43}],['compass 60 off, no warning',{err:60,warn:10}],['GPS wanders 7 m, claims 5',{noise:7,acc:5}],['GPS steadily 6 m off, claims 5',{off:6,noise:3,acc:5}],['GPS steadily 10 m off, claims 5',{off:10,noise:3,acc:5}],['GPS jumps 20 m for 8 s',{jump:1}],['poor GPS, admits it',{noise:9,acc:14}]];
const VV=[0,1];
const towns=['ely','stalbans','berkhamsted','oxford_centre'];
(async()=>{const srv=[L.serve(process.env.OLD||require('path').join(__dirname,'..','..','waychain-old'),P),L.serve(process.env.NEW||require('path').join(__dirname,'..'),P+1)],b=await L.chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
const IOS=[];for(const v of VV){const c=await b.newContext({userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)'});IOS.push(c)}const and=await b.newContext({userAgent:'Mozilla/5.0 (Linux; Android 15; Pixel 9)'});
for(const [i,[name,o]] of SC.entries()){if(i%N!==part)continue;const out=[[],[],[],[]];
 for(let k=0;k<14;k++)await Promise.all([0,1].map(async v=>{const p=await L.open(IOS[v],P+(v?1:0),towns[k%4]);await p.mouse.click(5,5);await p.waitForFunction(()=>Waychain.S.started,null,{timeout:8000});
  out[v].push(await p.evaluate(({o,k})=>{const W=Waychain,NW=W.NW;let q=k*7919+11;const rnd=()=>(q=q*16807%2147483647)/2147483647,g=()=>Math.sqrt(-2*Math.log(rnd()+1e-9))*Math.cos(6.283*rnd());Math.random=rnd;
   const D=W.doorsList().filter(d=>d.x>NW.x0+50&&d.x<NW.x0+NW.w-50&&d.y>NW.y0+50&&d.y<NW.y0+NW.h-50);let R=null,tot=0;
   for(let n=0;n<400&&!R;n++){const d=D[Math.floor(rnd()*D.length)],an=rnd()*6.283,r=170+rnd()*60,x=W.planRoute(d,d.x+r*Math.sin(an),d.y+r*Math.cos(an));if(!x)continue;const s1=x.stages.length?Math.max(...x.stages.map(z=>z.s1||0)):0;let s=0,a=x.at(0);tot=0;while(s<600){const c=x.at(s+1);if(Math.hypot(c[0]-a[0],c[1]-a[1])<.05)break;a=c;s++}if(s>=150)R=x,tot=s}
   if(!R)return{err:'no route'};
   const S0=__sim.t=1.7988e12;__sim.on=true;W.PF.P=null;const nd=a=>(a+540)%360-180,brg=s=>{const a=R.at(Math.max(0,s-1)),c=R.at(s+1.5);return(Math.atan2(c[0]-a[0],c[1]-a[1])*57.29578+360)%360};
   const from=(o.from??25)*1e3,len=(o.len||45)*1e3;let s=0,h=brg(0),nx=0,ny=0,next=0,lastG=0,yb=0;const sd=(o.noise||4),kx=W.ll2xy;const o0=kx(52,0),o1=kx(52.001,.001),la=v=>52+(v[1]-o0[1])/(o1[1]-o0[1])*.001,lo=v=>(v[0]-o0[0])/(o1[0]-o0[0])*.001;
   const G=[],H=[],HA=[];let T=0,err=null;const bias=g()*.3,max=Math.min(tot-2,150);
   for(T=0;s<max&&T<240e3;T+=20){__sim.to(S0+T);const inn=T>=from&&T<from+len,stop=o.stop&&T>40e3&&T<60e3;
    try{if(!stop)s+=(o.v||1.25)*.02;const nh=brg(s);let dh=nd(nh-h);dh=Math.max(-3,Math.min(3,dh));h=(h+dh+360)%360;const w=dh/.02+bias+g()*4;
     if(!o.nogyro){const x=new Event('devicemotion'),m=9.68,a=o.android?[0,6,7.6]:[0,-6,-7.6];x.accelerationIncludingGravity={x:a[0],y:a[1],z:a[2]};const c=a.map(z=>(o.android?-1:1)*w*z/m);x.rotationRate=o.android?{beta:c[0],gamma:c[1],alpha:c[2]}:{alpha:c[0],beta:c[1],gamma:c[2]};dispatchEvent(x)}
     if(T%60===0){const ramp=inn?Math.min(1,(T-from)/4000):0,warned=inn&&T>=from+(o.late||0)*1e3&&!(o.flap&&T%5000<2000);const c=(h+(o.side||0)+(o.err||0)*ramp*1+g()*3+720)%360||0;for(let j=0;j<2;j++){const x=new Event('deviceorientation');Object.assign(x,{beta:38,gamma:0,alpha:0,webkitCompassHeading:isNaN(c)?h:c,webkitCompassAccuracy:o.warn===null?null:warned?o.warn:10});dispatchEvent(x)}}
     if((!stop||o.shuf&&rnd()<.012)&&T>=next){W.onStep(S0+T);next=T+560}
     if(T%1000===0){nx=.9*nx+g()*sd*.44/1.41;ny=.9*ny+g()*sd*.44/1.41;const u=R.at(s),v=[u[0]+nx+(o.off||0)*.8+(o.jump&&T>40e3&&T<48e3?20:0),u[1]+ny+(o.off||0)*.6];if(!(o.lost&&T>40e3))W.onGps({coords:{latitude:la(v),longitude:lo(v),accuracy:o.acc||sd+1,speed:o.nospd?null:stop?Math.abs(g())*.1:(o.v||1.25)*.92+g()*.12,heading:o.nocourse||stop?null:(h+g()*8+360)%360}});
      if(W.PF.P&&T>8000){const e=W.PF.est();G.push(Math.hypot(e.x-u[0],e.y-u[1]));const de=Math.abs(nd(W.S.heading-h-(o.side||0)));(inn?H:HA).push(de)}}
    }catch(x){err=err||x.message}}return{G,H,HA,err}},{o,k}));await p.close()}));
 const q=(A,f)=>{A=A.slice().sort((a,b)=>a-b);return A.length?A[Math.floor(f*(A.length-1))].toFixed(1):'-'};
 const mean=a=>a.reduce((x,y)=>x+y,0)/a.length,M=[0,1].map(v=>out[v].map(r=>r.G&&r.G.length?mean(r.G):null));const ok=M[0].map((_,k)=>k).filter(k=>M.every(m=>m[k]!=null));
 const st=v=>{const a=ok.flatMap(k=>out[v][k].G);return mean(ok.map(k=>M[v][k])).toFixed(2)+' (90% '+q(a,.9)+', worst '+q(a,1)+')'};const cmp=(a,b)=>{const d=ok.map(k=>M[b][k]-M[a][k]);const m=mean(d),se=Math.sqrt(mean(d.map(x=>(x-m)**2))/(d.length-1));return 'change '+m.toFixed(2)+' +/- '+(2*se).toFixed(2)+', better in '+d.filter(x=>x<0).length+'/'+d.length};
 console.log(name.padEnd(32),'old',st(0),'| new',st(1),'\n     ',cmp(0,1),out.flat().find(r=>r.err)?.err||'')}
await b.close();srv.forEach(x=>x.close())})().catch(e=>{console.log(e.message.slice(0,400));process.exit(1)});
