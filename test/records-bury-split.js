/* 网络坐庄输给真人防守:输在扣底,还是输在打牌?(只输出汇总,不输出任何玩家 / 牌局标识)
 *
 *   node test/records-bury-split.js <牌谱.jsonl> --nnrec --shard=0/2 --out=ai3/out/bury-split/p0.json   # 跑(最多两片并行)
 *   node test/records-bury-split.js --report ai3/out/bury-split/p0.json ai3/out/bury-split/p1.json      # 汇总
 *
 * A 组 = AI(nn-*)坐庄、真人在守方、人亲手出 ≥ 80% 的局。同一副牌同一主,从第 1 墩起:
 *   ACT  记录的真实结果;SAME 四家都是记录那一版网络模块(保真对照);HS 只把人那一座换成 c0807;
 *   ALL  四家 c0807(纯网络,无收官搜索),记录的扣底;N / S / KP / XP 只换扣底(c0807 扣底网络 argmax / 扣底搜索最优 /
 *        网络扣底把分换出来 / 专家规则分一律不埋),仍四家 c0807。
 * B 组 = 真人坐庄且亲手扣底:H(真人扣法)/ N(c0807 扣底网络)/ E(当前手写引擎),四家 c0807。
 * 指标是庄家队视角:pts = 100 − 守方总分(含抠底);lv = (庄队升级 − 守方升级)/2。 */
'use strict';
const fs=require('fs'), path=require('path'), vm=require('vm');
const {execFileSync}=require('child_process');
const ROOT=path.join(__dirname,'..');
const argv=process.argv.slice(2);
const opt=(k,d)=>{ const a=argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const files=argv.filter(a=>!a.startsWith('--'));
const BC=require('../ai3/rl/bury-control.js');

if(argv.includes('--report')) report(); else run();

async function run(){
  const S=require('./records-seat-swap.js');
  const {isTestGame}=require('./records-filter.js');
  const KERN=require('../ai3/kernel.js'), Net=require('../ai3/net.js'), NetPolicy=require('../ai3/policy.js');
  const CandNet=require('../ai3/cand-net.js'), BuryPolicy=require('../ai3/bury-policy.js'), BSR=require('../ai3/bury-search.js');
  const {typeOf,tsOf}=require('../ai3/view-state.js');
  const R=S.getCur(), code=S.code;
  const CK=path.join(ROOT,'ai3/out/rl4p/ckpt/c0807');
  const PNET=path.join(CK,'play');
  const playNet=new NetPolicy(Net.load(PNET),KERN.makeRng(1));
  const HOOK=require('../ai3/pnet-hook.js').create(PNET);
  const mkBury=tau=>{ const b=new BuryPolicy(CandNet.load(path.join(CK,'bury')),KERN.makeRng(1)); const n=b.net; for(let k=0;k<n.h2;k++) n.ow[k]*=tau; n.ob[0]*=tau; return b; };
  const buryNet=mkBury(1);
  const SEARCH=BSR.create({E:R,play:new NetPolicy(Net.load(PNET),KERN.makeRng(1)),
    nets:{n773:buryNet,samp:[{tag:'smpT1',pol:buryNet,n:4},{tag:'smpT2',pol:mkBury(0.5),n:6},{tag:'smpT3',pol:mkBury(0.33),n:6}]}});
  await S.initEngines();

  /* v0.8.7(无收官搜索)/ v0.8.8 的 nn-rl3 模块:工作树里已是 v0.8.9,从 git 抽当时那份 */
  const OLD={'v0.8.7':'39fa900','v0.8.8':'4499c00'}, oldMod={}, NNW={};
  for(const [v,c] of Object.entries(OLD)){
    const dir=path.join(ROOT,'ai3/out/bury-split/eng',v); fs.mkdirSync(dir,{recursive:true});
    for(const e of ['.js','.f32']){ const f=path.join(dir,'nn-rl3'+e);
      if(!fs.existsSync(f)) fs.writeFileSync(f,execFileSync('git',['show',c+':engines/nn-rl3'+e],{cwd:ROOT,maxBuffer:64<<20})); }
    const file=path.join(dir,'nn-rl3.js'), win={};
    const fetchShim=u=>{ let b; try{ b=fs.readFileSync(new URL(u)); }catch(e){ return Promise.resolve({ok:false,status:404}); }
      return Promise.resolve({ok:true,status:200,arrayBuffer:()=>Promise.resolve(b.buffer.slice(b.byteOffset,b.byteOffset+b.length))}); };
    const ctx={console,Math,Object,Array,Set,Map,JSON,String,Number,URL,performance,window:win,document:{currentScript:{src:'file://'+file}},fetch:fetchShim};
    ctx.globalThis=ctx; vm.runInContext(fs.readFileSync(file,'utf8'),vm.createContext(ctx));
    await win.__ENGINE_WAIT['nn-rl3']; oldMod[v]={win,eng:win.__ENGINES['nn-rl3']};
  }
  const enginesFor=r=>{
    const es=S.seatEngines(r,R), v=(String(r.version).match(/v\d+\.\d+\.\d+/)||[])[0], o=oldMod[v];
    if(!o) return es;
    o.win.__CUR_ENGINE=R;
    return es.map((e,s)=>(r.engines||[])[s]==='nn-rl3'?o.eng:e);
  };

  /* ---- 从第 1 墩打到底。pick(seat,st,plays) 返回牌;hook = 需要同步内核的策略 ---- */
  function result(D,defTrick,total,defendersWin,ups,kittyWon){
    const o=BC.outcome(total,defendersWin);
    return {pts:o.pts,lv:o.lv,win:o.win,total,defTrick,kitty:total-defTrick,kittyWon:kittyWon?1:0};
  }
  function playSeats(r,buriedRec,swapSeat,fid){   // SAME(swapSeat=null)/ HS
    const st=S.stateOf(r,0), T=r.trump, D=r.declSeat, es=enginesFor(r);
    let leader=D, defTrick=0, lastW=D, lastN=1, ti=0;
    if(swapSeat!=null) HOOK.begin(st.hands,st.buried,T,D);
    while(st.hands.some(h=>h.length)){
      const plays=[];
      for(let i=0;i<4;i++){
        const seat=(leader+i)%4, hand=st.hands[seat]; let cards;
        if(seat===swapSeat){
          cards=HOOK.pick(hand);
          if(!i){ const k=R.checkThrow(st.hands,seat,cards,T); if(!k.ok) cards=k.forced; }
          else{ const lead=R.classify(plays[0].cards,T); if(!R.isLegalFollow(hand,lead,cards,T)) cards=R.genFollow(hand,lead,T,R.rng(1)); }
          cards=cards.map(c=>hand.find(x=>x.id===c.id)||c);
        }else cards=S.decide(es[seat],r,st,seat,plays);
        if(swapSeat!=null) HOOK.sync(cards,!i);
        cards.forEach(c=>R.removeCard(hand,c)); plays.push({seat,cards});
      }
      st.history.push(...plays);
      const res=R.resolveTrick(plays,T);
      if(res.winner%2!==D%2) defTrick+=res.points;
      leader=lastW=res.winner; lastN=plays[0].cards.length; ti++;
    }
    const won=lastW%2!==D%2, sc=R.scoreRound({defPoints:defTrick,kitty:st.buried,defWonLastTrick:won,lastLeadSize:lastN});
    return result(D,defTrick,sc.total,sc.defendersWin,0,won);
  }
  const KST=KERN.newState(), KBUF=new Uint8Array(64);
  let nsync=0;
  function playAll(T,D,hands0,buried){   // 四家 c0807
    const hands=hands0.map(h=>h.slice());
    KERN.reset(KST,hands.map(h=>h.map(typeOf)),buried.map(typeOf),tsOf(T),T.rank,D);
    let leader=D, defTrick=0, lastW=D, lastN=1;
    while(hands.some(h=>h.length)){
      const plays=[];
      for(let i=0;i<4;i++){
        const seat=(leader+i)%4, hand=hands[seat];
        const ci=playNet.choose(KST), p=KERN.pos[ci], L=playNet.buf[p], used=new Set(); let cards=[];
        for(let k=0;k<L;k++){ const t=playNet.buf[p+1+k], c=hand.find(x=>typeOf(x)===t&&!used.has(x)); used.add(c); cards.push(c); }
        if(!i){ const k=R.checkThrow(hands,seat,cards,T); if(!k.ok) cards=k.forced; }
        else{ const lead=R.classify(plays[0].cards,T); if(!R.isLegalFollow(hand,lead,cards,T)) cards=R.genFollow(hand,lead,T,R.rng(1)); }
        cards=cards.map(c=>hand.find(x=>x.id===c.id)||c);
        const ts=cards.map(typeOf).sort((a,b)=>a-b); KBUF[0]=ts.length; for(let k=0;k<ts.length;k++) KBUF[1+k]=ts[k];
        if(!i){ if(KERN.playLead(KST,KBUF,0)!==0) nsync++; } else KERN.playFollow(KST,KBUF,0);
        cards.forEach(c=>R.removeCard(hand,c)); plays.push({seat,cards});
      }
      const res=R.resolveTrick(plays,T);
      if(res.winner%2!==D%2) defTrick+=res.points;
      leader=lastW=res.winner; lastN=plays[0].cards.length;
    }
    const won=lastW%2!==D%2, sc=R.scoreRound({defPoints:defTrick,kitty:buried,defWonLastTrick:won,lastLeadSize:lastN});
    return result(D,defTrick,sc.total,sc.defendersWin,0,won);
  }
  function actual(r){
    const D=r.declSeat; let defTrick=0; for(const t of r.tricks) if(t.winner%2!==D%2) defTrick+=t.points;
    const last=r.tricks[r.tricks.length-1], won=last.winner%2!==D%2;
    const buried=r.buried.map((x,i)=>({suit:x[0],rank:+x.slice(1),id:'b'+i}));
    const sc=R.scoreRound({defPoints:defTrick,kitty:buried,defWonLastTrick:won,lastLeadSize:last.plays[0].cards.length});
    return result(D,defTrick,sc.total,sc.defendersWin,0,won);
  }

  /* 结构指标(扣底后手里 25 张 + 底) */
  function feat(r,hand33,buried){
    const ts=r.trump.suit?'SHDC'.indexOf(r.trump.suit):4, rank=r.trump.rank;
    const all=hand33.map(typeOf), bur=buried.map(typeOf), rest=all.slice();
    for(const t of bur) rest.splice(rest.indexOf(t),1);
    const k=BC.keptMetrics(rest,bur,ts,rank), o=BC.keptMetrics(all,[],ts,rank), T=KERN.tbl(ts,rank);
    return {ptsBury:k.ptsBury,trumpBury:bur.filter(t=>T.eff[t]===4).length,voidsMade:k.voids-o.voids,voids:k.voids,short:k.short,junk:k.junk,
      aces:k.aces,acesBury:o.aces-k.aces,tLen:k.tLen};
  }

  const seen=new Map();
  for(const f of files) for(const l of fs.readFileSync(f,'utf8').split('\n')){ if(!l.trim()) continue; try{ const r=JSON.parse(l); seen.set(r.id,r); }catch(e){} }
  const excl={}, bump=k=>excl[k]=(excl[k]||0)+1, todo=[];
  for(const r of seen.values()){
    if(isTestGame(r)||r.partial||r.replay||!Array.isArray(r.buried)||r.buried.length!==8) continue;
    const net=/^nn-/.test((r.engines||[])[r.declSeat]||''), H=r.human??0;
    const isA=net&&(r.declSeat&1)!==(H&1), isB=r.declSeat===H&&r.buryBy==='h';
    if(!isA&&!isB) continue;
    if(H!==0){ bump('人不在 0 座'); continue; }
    let why=''; try{ why=S.verify(R,r); }catch(e){ why='重放出错'; }
    if(why){ bump('验收不过'); continue; }
    todo.push({r,grp:isA?'A':'B'});
  }
  todo.sort((a,b)=>(a.grp<b.grp?-1:a.grp>b.grp?1:0));
  const [si,sn]=opt('shard','0/1').split('/').map(Number);
  let list=todo.filter((_,i)=>i%sn===si); if(opt('limit')) list=list.slice(0,+opt('limit'));
  const rows=[], t0=Date.now();
  for(const {r,grp} of list){
    const restore=S.applyRules(r);
    try{
      const seenT={}, mkc=x=>{ const c={suit:x[0],rank:+x.slice(1),id:0}; const t=typeOf(c), k=seenT[t]||0; seenT[t]=k+1; c.id=t+54*k; return c; };
      const D=r.declSeat, hands=r.initialHands.map(h=>h.map(mkc)), buried=r.buried.map(mkc), hand33=hands[D].concat(buried);
      const T=r.trump;
      const alt=B=>{ const h=hands.map(x=>x.slice()); const rest=hand33.slice(); for(const c of B){ const i=rest.indexOf(c); if(i<0) throw new Error('扣法不在 33 张里'); rest.splice(i,1); } h[D]=rest; return {hands:h,B}; };
      const runB=B=>{ const a=alt(B); return playAll(T,D,a.hands,B); };
      const cardsOf=types=>{ const pool=hand33.slice(); return types.map(t=>pool.splice(pool.findIndex(c=>typeOf(c)===t),1)[0]); };
      const nb=buryNet.choose(hand33,T,null,{sample:false,record:false}).cards;
      const same=(a,b)=>{ const m={}; for(const c of b){ const t=typeOf(c); m[t]=(m[t]||0)+1; } let k=0; for(const c of a){ const t=typeOf(c); if(m[t]>0){ m[t]--; k++; } } return k; };
      const w={grp,share:S.humanShare(r).share,pid:r.pid,ver:(String(r.version).match(/v\d+\.\d+\.\d+/)||[])[0],eng:r.engines[D],nb:same(nb,buried),fH:feat(r,hand33,buried),fN:feat(r,hand33,nb)};
      if(grp==='A'){
        w.ACT=actual(r);
        w.SAME=playSeats(r,buried,null); w.HS=playSeats(r,buried,r.human);
        /* 保真:记录里 AI 座位的每一手,让当时的模块在真实局面上重选 */
        { const es=enginesFor(r), st=S.stateOf(r,0); let n=0,m=0;
          for(const t of r.tricks){ const plays=[];
            for(const p of t.plays){
              if(p.seat!==r.human){ const c=S.decide(es[p.seat],r,st,p.seat,plays); n++; if(S.sortKey(c.map(code))===S.sortKey(p.cards)) m++; }
              const cs=p.cards.map(x=>st.hands[p.seat].splice(st.hands[p.seat].findIndex(y=>code(y)===x),1)[0]); plays.push({seat:p.seat,cards:cs}); }
            st.history.push(...plays); }
          w.fid=[m,n]; }
        w.ALL=runB(buried); w.N=runB(nb);
        const seed=parseInt(String(r.seed),10)||rows.length+1;
        const sr=SEARCH.search({seed,declSeat:D,hand33,trump:{suit:T.suit,rank:T.rank},levels:r.levelsBefore.slice(),dealerKnown:r.dealer>=0,dealer:r.dealer>=0?r.dealer:D,
          declLog:(r.decl||[]).map(e=>({...e}))},{n0:+opt('n0','8'),keep:4,n1:+opt('n1','16')});
        w.S=runB(sr.cards); w.fS=feat(r,hand33,sr.cards); w.sn=same(sr.cards,nb);
        /* 网络扣底把分换出来:换成手里最低的非分非主 */
        { const ts=T.suit?'SHDC'.indexOf(T.suit):4, tb=KERN.tbl(ts,T.rank), rest=hand33.slice(); for(const c of nb) rest.splice(rest.indexOf(c),1);
          const rep=rest.filter(c=>tb.eff[typeOf(c)]!==4&&!tb.pts[typeOf(c)]).sort((a,b)=>tb.ord[typeOf(a)]-tb.ord[typeOf(b)]);
          const kp=nb.map(c=>tb.pts[typeOf(c)]&&rep.length?rep.shift():c);
          w.KP=runB(kp); w.fKP=feat(r,hand33,kp); }
        const xp=cardsOf(BC.expertBury(hand33.map(typeOf),T.suit?'SHDC'.indexOf(T.suit):4,T.rank,{ptsRule:'never'}));
        w.XP=runB(xp); w.fXP=feat(r,hand33,xp);
      }else{
        const E=R.aiDiscard(hand33.slice(),T);
        w.H=runB(buried); w.N=runB(nb); w.E=runB(E); w.fE=feat(r,hand33,E);
      }
      rows.push(w);
      if(rows.length<=3||rows.length%10===0) console.log(`  ${rows.length}/${list.length} ${grp} ${((Date.now()-t0)/1000).toFixed(0)}s`);
      fs.writeFileSync(opt('out'),JSON.stringify({excl,nsync,wall:(Date.now()-t0)/1000,rows}));
    }catch(e){ bump('跑失败:'+String(e.message).slice(0,80)); }
    finally{ restore(); }
  }
  fs.writeFileSync(opt('out'),JSON.stringify({excl,nsync,wall:(Date.now()-t0)/1000,rows}));
  console.log(`片 ${si}/${sn}: ${rows.length} 局,${((Date.now()-t0)/1000).toFixed(0)} s,内核不同步 ${nsync + HOOK.nsync},排除`,excl);
}

function report(){
  const parts=files.map(f=>JSON.parse(fs.readFileSync(f,'utf8')));
  const rows=parts.flatMap(p=>p.rows);
  for(const p of parts) console.log('排除',JSON.stringify(p.excl),'耗时',Math.round(p.wall)+'s','不同步',p.nsync);
  const mean=a=>a.reduce((x,y)=>x+y,0)/a.length;
  const sd=a=>{ const m=mean(a); return Math.sqrt(a.reduce((x,y)=>x+(y-m)**2,0)/(a.length-1)); };
  const f=(x,d=2)=>(x>=0?'+':'')+x.toFixed(d);
  const st=(a,d=2)=>a.length>1?`${f(mean(a),d)} ±${(sd(a)/Math.sqrt(a.length)).toFixed(d)} (n=${a.length})`:`n=${a.length}`;
  const clu=(rs,fn)=>{ const g={}; const m=mean(rs.map(fn)); for(const w of rs) g[w.pid]=(g[w.pid]||0)+fn(w)-m;
    const G=Object.values(g), n=rs.length, k=G.length; return Math.sqrt(k/(k-1)*G.reduce((a,x)=>a+x*x,0))/n; };
  const Aall=rows.filter(w=>w.grp==='A'), A=Aall.filter(w=>w.share<=0.2), B=rows.filter(w=>w.grp==='B');
  const groups=[['亲手≥80%',A],['亲手≥80% 且 nn-rl3',A.filter(w=>w.eng==='nn-rl3')],['托管≥80%(对照:人座其实是 AI)',Aall.filter(w=>w.share>=0.8)],['全部(含托管)',Aall]];
  const vars=['ACT','SAME','HS','ALL','N','S','KP','XP'], keys=['pts','lv','defTrick','kitty','kittyWon','win'];
  const fid=A.reduce((a,w)=>[a[0]+w.fid[0],a[1]+w.fid[1]],[0,0]);
  console.log(`\n==== A:AI 坐庄、人在守方 n=${Aall.length}(托管占多数),其中亲手≥80% n=${A.length},玩家 ${new Set(A.map(w=>w.pid)).size} 位;保真 ${(100*fid[0]/fid[1]).toFixed(1)}% (${fid[1]} 手) ====`);
  for(const v of ['v0.8.0','v0.8.4','v0.8.5','v0.8.6','v0.8.7','v0.8.8']){ const a=A.filter(w=>w.ver===v); if(a.length){ const x=a.reduce((s,w)=>[s[0]+w.fid[0],s[1]+w.fid[1]],[0,0]); console.log(`  ${v} n=${a.length} 保真 ${(100*x[0]/x[1]).toFixed(1)}%`); } }
  for(const [name,g] of groups){
    console.log(`\n-- ${name} n=${g.length}:各变体均值(庄队视角) --`);
    console.log('变体   庄队分/局   级/局    守方墩分  抠底分  抠底率  庄胜率');
    for(const v of vars) console.log(`${v.padEnd(5)} ${f(mean(g.map(w=>w[v].pts))).padStart(8)} ${f(mean(g.map(w=>w[v].lv)),3).padStart(8)} ${mean(g.map(w=>w[v].defTrick)).toFixed(1).padStart(8)} ${mean(g.map(w=>w[v].kitty)).toFixed(1).padStart(7)} ${(100*mean(g.map(w=>w[v].kittyWon))).toFixed(0).padStart(5)}% ${(100*mean(g.map(w=>w[v].win))).toFixed(0).padStart(5)}%`);
    const diff=(a,b,label)=>{ console.log(`  ${label}(${a}−${b}):`+keys.map(k=>`${k} ${st(g.map(w=>w[a][k]-w[b][k]),k==='lv'||k==='kittyWon'||k==='win'?3:2).replace(/ \(n=\d+\)/,'')}`).join(' | '));
      console.log(`      按玩家聚类 SE:pts ±${clu(g,w=>w[a].pts-w[b].pts).toFixed(2)} lv ±${clu(g,w=>w[a].lv-w[b].lv).toFixed(3)}`); };
    diff('ACT','HS','真人防守溢价(人座换 c0807)'); diff('ACT','ALL','真实 − 四家 c0807'); diff('ACT','SAME','真实 − 四家当时版本'); diff('HS','SAME','人座换 c0807 − 当时版本');
    for(const v of ['N','S','KP','XP']) diff(v,'ALL','换扣底 '+v+' − 记录扣底');
    diff('S','N','搜索 − 网络扣底'); diff('KP','N','不埋分 − 网络扣底'); diff('XP','N','专家不埋分 − 网络扣底');
  }
  console.log(`\n记录扣底与 c0807 argmax 相同张数:rl3 ${mean(A.filter(w=>w.eng==='nn-rl3').map(w=>w.nb)).toFixed(2)},rl1/2 ${mean(A.filter(w=>w.eng!=='nn-rl3').map(w=>w.nb)).toFixed(2)};搜索与 argmax 相同 ${mean(A.map(w=>w.sn)).toFixed(2)}`);
  const FK=['ptsBury','trumpBury','voidsMade','voids','short','junk','aces','acesBury','tLen'];
  const fm=(g,k)=>FK.map(x=>`${x} ${mean(g.map(w=>w[k][x])).toFixed(2)}`).join('  ');
  console.log('\n结构(A 全部):'); for(const k of ['fH','fN','fS','fKP','fXP']) console.log('  '+k.padEnd(4)+fm(Aall,k));

  console.log('\n==== A3:扣底特征分组(庄队视角;溢价 = ACT − HS,负 = 真人多拿) ====');
  const G=[['底分 0',w=>w.fH.ptsBury===0],['底分 5~10',w=>w.fH.ptsBury>0&&w.fH.ptsBury<=10],['底分 >10',w=>w.fH.ptsBury>10],
    ['埋主 0',w=>w.fH.trumpBury===0],['埋主 ≥1',w=>w.fH.trumpBury>0],['造断 0',w=>w.fH.voidsMade===0],['造断 ≥1',w=>w.fH.voidsMade>0],
    ['短门 0',w=>w.fH.short===0],['短门 ≥1',w=>w.fH.short>0],['零碎门 0',w=>w.fH.junk===0],['零碎门 ≥1',w=>w.fH.junk>0],
    ['实战抠底',w=>w.ACT.kittyWon],['实战未抠',w=>!w.ACT.kittyWon]];
  for(const [n,fn] of G){ const g=A.filter(fn); if(g.length<2){ console.log(`  ${n}: n=${g.length}`); continue; }
    console.log(`  ${n.padEnd(9)} n=${String(g.length).padStart(2)} 实战 ${st(g.map(w=>w.ACT.pts),1).replace(/ \(n=\d+\)/,'')} | ALL ${f(mean(g.map(w=>w.ALL.pts)),1)} | 溢价 ${st(g.map(w=>w.ACT.pts-w.HS.pts),1).replace(/ \(n=\d+\)/,'')} 其中抠底 ${f(mean(g.map(w=>-(w.ACT.kitty-w.HS.kitty))),1)}`); }
  const X=['ptsBury','trumpBury','voidsMade','short'];
  for(const [n,fy,extra] of [['实战庄队分',w=>w.ACT.pts,true],['真人溢价 ACT−HS',w=>w.ACT.pts-w.HS.pts,false]]){
    const o=BC.ols(A.map(w=>[...X.map(k=>w.fH[k]),...(extra?[w.ALL.pts]:[])]),A.map(fy));
    console.log(`  回归 ${n}(n=${A.length}):`+['截距',...X,...(extra?['ALL分(牌力)']:[])].map((k,i)=>`${k} ${f(o.beta[i])} (t=${o.t[i].toFixed(1)})`).join('  '));
  }

  console.log(`\n==== B:真人坐庄亲手扣底 n=${B.length},玩家 ${new Set(B.map(w=>w.pid)).size} 位 ====`);
  for(const v of ['H','N','E']) console.log(`  ${v} 庄队分 ${f(mean(B.map(w=>w[v].pts)))} 级 ${f(mean(B.map(w=>w[v].lv)),3)} 守方墩分 ${mean(B.map(w=>w[v].defTrick)).toFixed(1)} 抠底分 ${mean(B.map(w=>w[v].kitty)).toFixed(1)} 抠底率 ${(100*mean(B.map(w=>w[v].kittyWon))).toFixed(0)}%`);
  for(const [a,b] of [['N','H'],['E','H'],['N','E']]){
    console.log(`  ${a}−${b}: `+keys.map(k=>`${k} ${st(B.map(w=>w[a][k]-w[b][k]),k==='lv'||k==='kittyWon'||k==='win'?3:2).replace(/ \(n=\d+\)/,'')}`).join(' | '));
    console.log(`      按玩家聚类 SE:pts ±${clu(B,w=>w[a].pts-w[b].pts).toFixed(2)} lv ±${clu(B,w=>w[a].lv-w[b].lv).toFixed(3)}`);
  }
  console.log('  结构:'); for(const k of ['fH','fN','fE']) console.log('  '+k.padEnd(4)+fm(B,k));
  console.log('  结构配对差 H−N:'+FK.map(x=>`${x} ${st(B.map(w=>w.fH[x]-w.fN[x]),2).replace(/ \(n=\d+\)/,'')}`).join('  '));
  console.log(`  N 与真人相同张数 ${mean(B.map(w=>w.nb)).toFixed(2)}`);
}
