/* ai3/rl/eval-guess.js —— 收官猜牌的逐决策尺子:同一批决策点上比几种「猜牌」(抽世界)办法,按偷看真牌的推演打分。
 *   node ai3/rl/eval-guess.js --new=<三件套> --old=<三件套> --seed0=170000000 --n=500 --N=8 --K=4 --W=16 --z=1 --V=base,np,kw,npkw --out=<x.jsonl>
 * 新方对旧方、换座位两局,全程不搜索(网络 argmax 打完,轨迹与 eval-egsearch 的「不搜索」一致)。
 * 新方座位每个「手里 ≤ N 张(且 ≥ --Nmin,默认 0)、候选 > 1」的决策点:取网络前 K 个候选,
 *   真值 uo[c] = 候选 c 在真实四家牌 + 真底上用推演网络 argmax 打完的结果(本队得分、净升级);
 *   每种猜牌办法 v 照 eval-egsearch 的真搜索规则(同一批世界种子)选出 b_v,记 uo[b_v] − uo[0](这次改判按真值赚了多少)。
 *   另记猜牌本身的准头:acc = 抽出的世界里放对位置的牌占比;kpe = |抽出的底分 − 真底分|(自己不是庄家时)。
 * 猜牌办法(--V,逗号分隔;写法见 ai3/eg-pimc.js 的 parse):base = 原样;np = 加「没对子」;kw = 加扣底几率比(ai3/kitty-odds.json);npkw = 两样都加;
 *   后缀 -P β / -B β = 按别家出牌 / 扣底的似然加权重抽(如 npkw-P1)。
 * 每种子一行(断点续跑):{s,nd,go:[分,级],v:{名:{g:[分,级],nc,acc,kpe,nk,ess}}};分 = 本队得分差,级 = 净升级差 / 2(同 eval-egsearch 口径)。
 * --bel=<权重 json>:读牌网络(ai3/bel-net.js),猜牌办法 bn / bn-T1.3 … 用它(见 eg-pimc.js parse);另记 dw = 每个决策点 16 个世界里不同世界数之和。
 * --acconly=1:只量猜牌准头(不推演,g 全 0)。
 * 注意:各决策点的「改判收益」按一步偏离算、彼此重叠,噪声不比整局小;整局的定论用 eval-egsearch --V=…。 */
'use strict';
const fs=require('fs'), path=require('path');
const X=require('./lib3.js'), {L,K}=X;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const NEWD=path.resolve(arg('new')), OLDD=path.resolve(arg('old')), S0=+arg('seed0','170000000'), N=+arg('n','100');
const EGN=+arg('N','8'), NMIN=+arg('Nmin','0'), KC=+arg('K','4'), OUT=arg('out',''), RB=arg('rb','mix'), NW=+arg('W','16'), Z=+arg('z','1');
const VN=arg('V','base,np,kw,npkw').split(','), ACCONLY=arg('acconly','0')==='1';
const KODDS=JSON.parse(fs.readFileSync(path.join(__dirname,'..','kitty-odds.json'),'utf8')).odds;
const BS=require('../bury-search.js');
const pinsOf=op=>BS.pinsFromLog({declLog:op.declLog,dealerKnown:op.dealerKnown,levels:op.M.levels,dealer:op.M.dealer,declSeat:-1});
const E=require('../../ai2/sim.js').loadEngine();
const pn=X.loadTriple(NEWD,E,'new'), po=X.loadTriple(OLDD,E,'old');
const dn=X.mkDecider(E,pn,false), dO=X.mkDecider(E,po,false);
const rp=L.mkPolicy(path.resolve(arg('roll',path.join(NEWD,'play'))),'roll');
const BELP=arg('bel',''), BEL=BELP?require('../bel-net.js').load(path.resolve(BELP)):null;
const PS=require('../eg-pimc.js').create({L,K,roll:rp,buryNet:pn.bury.net,W:NW,z:Z,kodds:KODDS,bel:BEL}), WS=PS.WS;
const VOPT={}; for(const v of VN) VOPT[v]=PS.parse(v);
const CB=new Uint8Array(64);
function acc(st,W){                                       // 抽出的世界 W 与真实 st:放对位置的牌数 / 没见过的牌数;底分差
  let ok=0, tot=0;
  for(const s of WS.seats){ for(let t=0;t<54;t++){ const a=W.hand[s*54+t], b=st.hand[s*54+t]; ok+=a<b?a:b; } tot+=st.hn[s]; }
  let kpe=0;
  if(WS.hasKit){ for(let t=0;t<54;t++){ const a=W.kitty[t], b=st.kitty[t]; ok+=a<b?a:b; } tot+=8; kpe=Math.abs(W.kittyPts-st.kittyPts); }
  return [ok/tot,kpe];
}
function pimc(st,seat,cands,pins,opt,rs,o){
  let a=0, k=0, sm=0; const tq=process.hrtime.bigint(), seen=new Set();
  const {b}=PS.choose(st,seat,cands,pins,opt,rs,o,(W,mu)=>{ const q=acc(st,W); a+=q[0]*mu; k+=q[1]*mu; sm+=mu; seen.add(WS.seats.map(s=>W.hand.subarray(s*54,s*54+54).join('')).join('|')+(WS.hasKit?W.kitty.join(''):'')); },ACCONLY);
  o.dw+=seen.size; o.acc+=a/sm; if(WS.hasKit){ o.kpe+=k/sm; o.nk++; }
  o.ms+=Number(process.hrtime.bigint()-tq)/1e6;
  return b;
}

const ST=K.newState();
function playOne(op,nt,row){
  const pins=pinsOf(op);
  const st=ST; K.reset(st,op.hT,op.kT,op.ts,op.level,op.declSeat);
  const roles=[0,1,2,3].map(s=>(s&1)===nt?pn.play:po.play);
  const used=new Set(); for(const r of roles) used.add(r);
  let k=0; for(const p of used) p.rng=K.makeRng(op.seed*31+(++k)*1009+7);
  let dec=0;
  while(!K.done(st)){
    const seat=st.cur, pol=roles[seat];
    const n=L.evalPolicy(pol,st);
    let i=n>1?L.argmax(pol.sc,n):0, buf=pol.buf, pos=K.pos[i];
    if((seat&1)===nt&&n>1&&st.hn[seat]<=EGN&&st.hn[seat]>=NMIN){
      const ord=[]; for(let j=0;j<n;j++) ord.push(j);
      ord.sort((a,b)=>pol.sc[b]-pol.sc[a]||a-b);
      const cands=ord.slice(0,KC).map(j=>{ const p=K.pos[j], ln=pol.buf[p]; return pol.buf.slice(p,p+1+ln); });
      const rs=op.seed*7919+(dec++)*131+nt;
      const uo=[], uoP=[], uoL=[];
      for(const c of cands){ if(ACCONLY){ uo.push(0); uoP.push(0); uoL.push(0); continue; } uo.push(PS.rollout(st,c,seat,rs)); uoP.push(PS.lastPts); uoL.push(PS.lastLv); }
      let bo=0;                                           // 偷看的最优(同 eval-egsearch 天花板:效用最高、严格好过首选)
      for(let j=1;j<uo.length;j++) if(uo[j]>uo[bo]+1e-9) bo=j;
      row.nd++; row.go[0]+=uoP[bo]-uoP[0]; row.go[1]+=(uoL[bo]-uoL[0])/2;
      for(const v of VN){
        const o=row.v[v], b=pimc(st,seat,cands,pins,VOPT[v],rs,o);
        o.g[0]+=uoP[b]-uoP[0]; o.g[1]+=(uoL[b]-uoL[0])/2; if(b!==0) o.nc++;
      }
      CB.set(cands[0]); buf=CB; pos=0;
    }
    if(st.nPlays===0) K.playLead(st,buf,pos); else K.playFollow(st,buf,pos);
  }
}

const done=new Set();
if(OUT&&fs.existsSync(OUT)) for(const ln of fs.readFileSync(OUT,'utf8').split('\n')) if(ln.trim()){ try{ done.add(JSON.parse(ln).s); }catch(e){} }
const t0=Date.now(); let nrun=0;
for(let s=0;s<N;s++){
  const seed=S0+s; if(done.has(seed)) continue;
  const row={s:seed,nd:0,go:[0,0],v:{}};
  for(const v of VN) row.v[v]={g:[0,0],nc:0,acc:0,kpe:0,nk:0,ess:0,ms:0,dw:0};
  for(const nt of [0,1]){
    const op=X.openGame(E,seed,{learn:[nt===0,nt===1],learnDec:dn,oppDec:dO,rb:RB});
    playOne(op,nt,row);
  }
  row.go=row.go.map(x=>+x.toFixed(3));
  for(const v of VN){ const o=row.v[v]; o.g=o.g.map(x=>+x.toFixed(3)); o.acc=+o.acc.toFixed(4); o.kpe=+o.kpe.toFixed(3); o.ess=+o.ess.toFixed(3); o.ms=Math.round(o.ms); }
  if(OUT) fs.appendFileSync(OUT,JSON.stringify(row)+'\n'); else console.log(JSON.stringify(row));
  nrun++;
}
console.log(`done ${nrun} seeds (${done.size} skipped) in ${((Date.now()-t0)/1000).toFixed(0)}s, nopair fallbacks ${WS.npFail}`);
