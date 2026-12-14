/* ai3/rl/eval-egsearch.js —— 收官搜索(网络推演)的天花板:内核里真实开局,全 argmax,同种子「不搜索 / 搜索」两遍逐局配对。
 *   node ai3/rl/eval-egsearch.js --new=<三件套> --old=<三件套> --seed0=160000000 --n=1000 --N=8 --K=4 [--roll=<play 目录>] --out=<x.jsonl>
 * 新方 = 三件套;第二遍里新方两个座位在「手里 ≤ N 张、候选 > 1」时搜索:按网络打分取前 K 个候选,
 *   每个候选在【真实四家牌 + 真底牌】上(偷看,所以是天花板)打下去,四家都用推演网络(默认新方 play)argmax 打完这一手,
 *   取本队效用 L.utility(级 + 0.008 × 分,= 训练目标)最高的;不比网络首选严格更好就留首选。
 * 旧方 = 另一套三件套(推演里不知道旧方是谁,所以对旧方的推演有模型误差;旧方 = 新方时推演对对手是精确的,上限更高)。
 * 每个种子换座位两局(口径同 eval-vs3:分/局 = 新方每局得分 − 100,级/局 = 净升级差 / 2)。
 * 逐种子一行 JSON 追加到 --out(断点续跑:已有的种子跳过):{s,b:[d0,d1],x:[d0,d1],bl:[l0,l1],xl:[l0,l1],nd,nc,g}
 *   b / bl = 不搜索,x / xl = 搜索;nd = 搜索的决策数,nc = 改判数,g = 推演里改判的效用增益之和。
 * 自检:--check=1 时不搜索那一遍与 X.playGame(同参数)逐局对结果。 */
'use strict';
const fs=require('fs'), path=require('path');
const X=require('./lib3.js'), {L,K}=X;
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const NEWD=path.resolve(arg('new')), OLDD=path.resolve(arg('old')), S0=+arg('seed0','160000000'), N=+arg('n','100');
const EGN=+arg('N','8'), KC=+arg('K','4'), OUT=arg('out',''), CHECK=arg('check','0')==='1', RB=arg('rb','mix');
const E=require('../../ai2/sim.js').loadEngine();
const pn=X.loadTriple(NEWD,E,'new'), po=X.loadTriple(OLDD,E,'old');
const dn=X.mkDecider(E,pn,false), dO=X.mkDecider(E,po,false);
const rp=L.mkPolicy(path.resolve(arg('roll',path.join(NEWD,'play'))),'roll');      // 推演用的独立实例(自己的 buf / rng,不打乱正局)

const RST=K.newState(), CB=new Uint8Array(64);
function rollout(st,cand,seat,rseed){
  K.copy(RST,st); rp.rng=K.makeRng(rseed);
  if(RST.nPlays===0) K.playLead(RST,cand,0); else K.playFollow(RST,cand,0);
  while(!K.done(RST)){
    const n=L.evalPolicy(rp,RST), i=n>1?L.argmax(rp.sc,n):0, p=K.pos[i];
    if(RST.nPlays===0) K.playLead(RST,rp.buf,p); else K.playFollow(RST,rp.buf,p);
  }
  const sc=K.score(RST);
  return L.utility({total:sc.total,defendersWin:sc.defendersWin,ups:sc.ups},seat&1,RST.declarer&1);
}

/* 一局打牌(复刻 L.playKernelGame 的 argmax 路径);search=true 时新方座位按上面的规则搜索 */
const ST=K.newState();
function playOne(op,nt,search,stat){
  const st=ST; K.reset(st,op.hT,op.kT,op.ts,op.level,op.declSeat);
  const roles=[0,1,2,3].map(s=>(s&1)===nt?pn.play:po.play);
  const used=new Set(); for(const r of roles) used.add(r);
  let k=0; for(const p of used) p.rng=K.makeRng(op.seed*31+(++k)*1009+7);
  let dec=0;
  while(!K.done(st)){
    const seat=st.cur, pol=roles[seat];
    const n=L.evalPolicy(pol,st);
    let i=n>1?L.argmax(pol.sc,n):0, buf=pol.buf, pos=K.pos[i];
    if(search&&(seat&1)===nt&&n>1&&st.hn[seat]<=EGN){
      const ord=[]; for(let j=0;j<n;j++) ord.push(j);
      ord.sort((a,b)=>pol.sc[b]-pol.sc[a]||a-b);
      const cands=ord.slice(0,KC).map(j=>{ const p=K.pos[j], ln=pol.buf[p]; return pol.buf.slice(p,p+1+ln); });   // 先拷出来:推演会改 K.pos
      const rs=op.seed*7919+(dec++)*131+nt;
      const u=cands.map(c=>rollout(st,c,seat,rs));
      let b=0; for(let j=1;j<u.length;j++) if(u[j]>u[b]+1e-9) b=j;
      stat.nd++; if(b!==0){ stat.nc++; stat.g+=u[b]-u[0]; }
      CB.set(cands[b]); buf=CB; pos=0;
    }
    if(st.nPlays===0) K.playLead(st,buf,pos); else K.playFollow(st,buf,pos);
  }
  const sc=K.score(st);
  return {total:sc.total,defendersWin:sc.defendersWin,ups:sc.ups,declTeam:st.declarer&1};
}
function netLv(r,team){ const defUp=r.defendersWin?1+r.ups:0, decUp=r.defendersWin?0:r.ups;
  const iAmDecl=team===r.declTeam; return (iAmDecl?decUp:defUp)-(iAmDecl?defUp:decUp); }
const pts=(r,nt)=>{ const p=r.declTeam===nt?200-r.total:r.total; return p-(200-p); };

const done=new Set();
if(OUT&&fs.existsSync(OUT)) for(const ln of fs.readFileSync(OUT,'utf8').split('\n')) if(ln.trim()){ try{ done.add(JSON.parse(ln).s); }catch(e){} }
const t0=Date.now(); let nrun=0, nbad=0;
for(let s=0;s<N;s++){
  const seed=S0+s; if(done.has(seed)) continue;
  const row={s:seed,b:[],x:[],bl:[],xl:[],nd:0,nc:0,g:0};
  for(const nt of [0,1]){
    const op=X.openGame(E,seed,{learn:[nt===0,nt===1],learnDec:dn,oppDec:dO,rb:RB});
    const rb=playOne(op,nt,false,row);
    if(CHECK){ const {res}=X.playGame(E,seed,{learn:[nt===0,nt===1],cur:pn,learnDec:dn,opp:po,oppDec:dO,rec:null,gi:0,rb:RB,noPlayRec:true,greedy:true});
      if(res.total!==rb.total||res.declTeam!==rb.declTeam||res.ups!==rb.ups) nbad++; }
    const rx=playOne(op,nt,true,row);
    row.b.push(pts(rb,nt)); row.x.push(pts(rx,nt)); row.bl.push(netLv(rb,nt)); row.xl.push(netLv(rx,nt));
  }
  row.g=+row.g.toFixed(4);
  if(OUT) fs.appendFileSync(OUT,JSON.stringify(row)+'\n'); else console.log(JSON.stringify(row));
  nrun++;
}
console.log(`done ${nrun} seeds (${done.size} skipped) in ${((Date.now()-t0)/1000).toFixed(0)}s`+(CHECK?`, check mismatches ${nbad}`:''));
