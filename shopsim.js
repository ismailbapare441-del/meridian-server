/* ===== SHOP SIM: shared by the browser (single player) and the multiplayer server ===== */
const ShopSim=(function(){
  const CAT={water:[15,0],juice:[35,0],cola:[30,0],energy:[60,0],choco:[40,0],chips:[25,0],biscuit:[20,0],chocolate:[35,0],nuts:[45,0],cake:[40,0],
    bread:[30,0],milk:[55,1],egg:[30,0],noodles:[25,0],cheese:[70,1],icecream:[45,1],pizza:[160,1],nugget:[90,1],kebab:[110,1],
    banana:[20,0],apple:[30,0],orange:[25,0],mango:[50,0],cucumber:[15,0],soap:[25,0],paste:[40,0],tissue:[20,0],wash:[90,0],shampoo:[70,0]};
  const NAMES=['রাহিম','করিম','সুমি','নাদিয়া','হাসান','মিতা','রফিক','তানিয়া','জামাল','শিউলি','ফারুক','রুবিনা'];
  const DEF_NAME='আমাদের দোকান',MAXLOG=30;
  const cleanName=v=>String(v==null?'':v).replace(/[<>&"'`]/g,'').trim().slice(0,20);
  const COLD={drinks:1,frozen:1};
  for(const id of ['water','juice','cola','energy','choco','icecream','pizza','nugget','kebab'])CAT[id][1]=1;
  const LOCS=['s0','s1','s2','s3','fr'],CAP=40,PRICE=1000,MAXC=5;
  const sum=o=>{let n=0;for(const k in o)n+=o[k];return n;};
  const wholesale=id=>Math.round(CAT[id][0]*.6);
  function newShop(){return{name:DEF_NAME,log:[],owned:false,owners:[],till:0,sales:0,back:{},deliv:{},loc:{s0:{},s1:{},s2:{},s3:{},fr:{}},cust:[],nid:1,nextC:0};}
  const int=(v,a,b)=>{v=Math.floor(+v);return v>=a?(v<=b?v:b):a;};
  function cleanMap(o,cap){const r={};if(o&&typeof o==='object'){let t=0;for(const id in o){if(!CAT[id])continue;const n=int(o[id],0,999);if(!n)continue;const k=Math.min(n,cap-t);if(k<=0)break;r[id]=k;t+=k;}}return r;}
  function norm(s){
    const d=newShop();if(!s||typeof s!=='object')return d;
    d.name=cleanName(s.name)||DEF_NAME;
    if(Array.isArray(s.log))d.log=s.log.slice(0,MAXLOG).map(e=>({t:int(e&&e.t,0,9e15),who:cleanName(e&&e.who)||'?',total:int(e&&e.total,0,10000000),items:(Array.isArray(e&&e.items)?e.items:[]).slice(0,8).map(x=>[String(x&&x[0]||'').slice(0,20),int(x&&x[1],1,999)]).filter(x=>CAT[x[0]])}));
    d.owned=!!s.owned;d.till=int(s.till,0,10000000);d.sales=int(s.sales,0,10000000);
    if(Array.isArray(s.owners))d.owners=s.owners.slice(0,10).map(o=>({pid:String(o&&o.pid||'').slice(0,40),name:String(o&&o.name||'').replace(/[<>&"'`]/g,'').slice(0,16)})).filter(o=>o.pid);
    d.back=cleanMap(s.back,2000);d.deliv=cleanMap(s.deliv,200);
    for(const k of LOCS)d.loc[k]=cleanMap(s.loc&&s.loc[k],CAP);
    if(!d.owners.length)d.owned=false;
    return d;
  }
  const isOwner=(s,pid)=>s.owned&&s.owners.some(o=>o.pid===pid);
  function apply(s,op,a,who){
    a=a||{};
    if(op==='buy'){
      if(s.owned)return{ok:false,msg:'দোকান আগেই কেনা হয়ে গেছে'};
      s.owned=true;s.owners=[{pid:who.pid,name:who.name||''}];return{ok:true,cost:PRICE,msg:'দোকান কিনেছেন'};
    }
    if(!isOwner(s,who.pid))return{ok:false,msg:'এটা আপনার দোকান নয়'};
    const id=String(a.id||''),n=int(a.n,1,999);
    if(op==='rename'){const nm=cleanName(a.name);if(!nm)return{ok:false,msg:'নাম লিখুন'};s.name=nm;return{ok:true,msg:'দোকানের নাম বদলে "'+nm+'" হয়েছে'};}
    if(op==='order'){
      if(!CAT[id])return{ok:false,msg:'ভুল জিনিস'};
      const k=Math.min(n,50);if(sum(s.deliv)+k>200)return{ok:false,msg:'সামনে অনেক মাল জমে আছে, আগে ভেতরে তুলুন'};
      s.deliv[id]=(s.deliv[id]||0)+k;return{ok:true,cost:wholesale(id)*k,msg:k+'টি অর্ডার হয়েছে, দোকানের সামনে এসেছে'};
    }
    if(op==='collect'){
      const c=sum(s.deliv);if(!c)return{ok:false,msg:''};
      for(const x in s.deliv)s.back[x]=(s.back[x]||0)+s.deliv[x];s.deliv={};return{ok:true,msg:c+'টি মাল ভেতরের গুদামে রাখা হয়েছে'};
    }
    if(op==='place'||op==='take'){
      const loc=String(a.loc||'');if(!LOCS.includes(loc)||!CAT[id])return{ok:false,msg:''};
      if(op==='place'){
        if((loc==='fr')!==!!CAT[id][1])return{ok:false,msg:loc==='fr'?'ফ্রিজে শুধু ঠান্ডা জিনিস রাখা যায়':'ঠান্ডা জিনিস ফ্রিজে রাখুন'};
        const k=Math.min(n,s.back[id]||0,CAP-sum(s.loc[loc]));
        if(k<=0)return{ok:false,msg:(s.back[id]||0)?'এই তাকে জায়গা নেই':'গুদামে এই জিনিস নেই'};
        s.back[id]-=k;if(!s.back[id])delete s.back[id];s.loc[loc][id]=(s.loc[loc][id]||0)+k;return{ok:true,msg:k+'টি সাজানো হয়েছে'};
      }
      const k=Math.min(n,s.loc[loc][id]||0);if(k<=0)return{ok:false,msg:''};
      s.loc[loc][id]-=k;if(!s.loc[loc][id])delete s.loc[loc][id];s.back[id]=(s.back[id]||0)+k;return{ok:true,msg:k+'টি গুদামে ফেরত গেছে'};
    }
    if(op==='withdraw'){
      const share=Math.floor(s.till/s.owners.length);if(share<=0)return{ok:false,msg:'ক্যাশ বাক্সে তোলার মতো টাকা নেই'};
      s.till-=share;return{ok:true,gain:share,msg:'আপনার ভাগ তুলেছেন'};
    }
    return{ok:false,msg:''};
  }
  function spawn(s,now,rnd){
    const av=[];for(const k of LOCS)for(const id in s.loc[k])if(s.loc[k][id]>0)av.push([k,id]);
    if(!av.length)return null;
    let left=1+Math.floor(rnd()*5),tries=0;const items=[];
    while(left>0&&tries++<14){
      const live=av.filter(x=>s.loc[x[0]][x[1]]>0);if(!live.length)break;
      const x=live[Math.floor(rnd()*live.length)];
      const n=Math.min(left,s.loc[x[0]][x[1]],1+Math.floor(rnd()*2));
      s.loc[x[0]][x[1]]-=n;if(!s.loc[x[0]][x[1]])delete s.loc[x[0]][x[1]];
      const e=items.find(q=>q.id===x[1]&&q.loc===x[0]);if(e)e.n+=n;else items.push({id:x[1],n,loc:x[0]});left-=n;
    }
    if(!items.length)return null;
    let total=0,units=0;for(const e of items){total+=CAT[e.id][0]*e.n;units+=e.n;}
    const c0=s.cust.filter(c=>c.ctr===0).length,c1=s.cust.filter(c=>c.ctr===1).length;
    const pay=4+3.5*items.length+3+2+.8*units;
    return{id:s.nid++,t0:now,items,total,units,ctr:c0<=c1?0:1,pay,end:pay+5,paid:false,look:Math.floor(rnd()*1000000)};
  }
  function tick(s,now,rnd){
    if(!s.owned)return false;let ch=false;
    for(const c of s.cust)if(!c.paid&&now>=c.t0+c.pay*1000){c.paid=true;s.till+=c.total;s.sales++;ch=true;s.log.unshift({t:now,who:NAMES[c.look%NAMES.length],total:c.total,items:c.items.map(e=>[e.id,e.n])});if(s.log.length>MAXLOG)s.log.length=MAXLOG;}
    const n0=s.cust.length;s.cust=s.cust.filter(c=>now<c.t0+c.end*1000);if(s.cust.length!==n0)ch=true;
    if(now>=s.nextC&&s.cust.length<MAXC){const c=spawn(s,now,rnd);if(c){s.nextC=now+(9+rnd()*14)*1000;s.cust.push(c);ch=true;}}
    return ch;
  }
  function pub(s,now){return JSON.parse(JSON.stringify(Object.assign({},s,{cust:s.cust.map(c=>Object.assign({},c,{t0:undefined,age:(now-c.t0)/1000}))})));}
  return{CAT,LOCS,CAP,PRICE,wholesale,newShop,norm,apply,tick,pub,isOwner,sum};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=ShopSim;
