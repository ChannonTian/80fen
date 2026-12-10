/* ai3/rl/bury-control.js —— 「扣底好不好,看庄家手里留了什么(控制力)」的尺子。内核路径和真人牌谱路径共用同一份代码。
 *
 * 输入一律是「牌种」(0..53,同 kernel:花色序 S,H,D,C × 13 + (点数−2);52 小王,53 大王),ts = 主花色 0..3(无主 = 4),tr = 级牌点数。
 *
 * A. 扣底后手里 25 张的结构 keptMetrics(handT25,kittyT8,ts,tr)(全部是数)
 *   side 副牌花色 = 非主花色(有主花色时 3 门,无主花色时 4 门);副牌里不含级牌和王(它们算主)。
 *   voids        副牌花色里一张不剩的门数
 *   junk         「零碎门」:副牌花色里只剩 1~2 张、而且没有该门的最大牌(A;级牌是 A 时是 K)
 *   junkCards    零碎门里的牌张数
 *   short        副牌花色里只剩 1~2 张的门数(不管有没有 A)
 *   aces         手里副牌最大牌(A)的张数
 *   ak           同时有 A 和 K 的副牌花色数(A-K 连着,能连续领出 / 保持出牌权)
 *   topPairs     手里有该门最大牌的对子(AA 或 AAKK 拖拉机的开头)的副牌花色数
 *   masters      Σ 每门「从最大牌往下数、连续持有」的张数:每个牌种持有 2 张就继续往下数,1 张就数上这 1 张后停;例 AAK → 3,AK → 1(A 只有 1 张,K 就不连),KK → 0
 *   tLen         主牌张数(王 + 级牌 + 主花色牌)
 *   jokers       王的张数;tTop = 主牌里「级牌及以上」的张数(王 + 两种级牌);tMasters = 主牌从大王往下的连续持有张数(同 masters 的算法)
 *   tPairs       主牌对子数
 *   ptsKept      手里 25 张的分;ptsBury 底牌的分;ptsKeptSide 手里副牌里的分
 *
 * B. 打牌过程 playMetrics(g)(g = {ts,tr,declSeat,hands:[4 座位 25 张牌种],tricks:[{plays:[{seat,types}],winner,pts}],kittyPts,mult};庄家队 = declSeat&1 那一队)
 *   (1) 庄家队「领出连续」:连续由庄家队领出的墩数(领出的人赢了才能接着领,所以一段 = 连赢若干墩 + 可能最后一墩领出被赢走)。
 *       firstRun = 第 1 段(从第 1 墩起)的长度;runs = 段数;meanRun / maxRun = 各段长度均值 / 最大;declLeadTricks = 庄家队领出的总墩数;
 *       declLeadFail = 庄家队领出、却被对方赢走的墩数;declLeadFailPts = 这些墩里的分。
 *   (2) 「夺回时间」:庄家队丢掉出牌权(对方赢了一墩)之后,对方连续领出的墩数,直到庄家队再赢一墩;一段 = 一次丢权。
 *       oppEps = 丢权次数;regainMean / regainMax = 每次对方连领的墩数均值 / 最大(1 = 马上夺回);regainNever = 打到底都没夺回的次数;
 *       oppLeadTricks = 对方领出的总墩数;oppLedPts = 对方领出的墩里的分(这些墩全是对方赢还是庄家队抢回来,分别见下)。
 *   (3) 「对方白领」:对方领出副牌花色(不是主),而庄家队两家都既毙不了也压不过 —— 庄家队座位在领出那一刻,
 *       要么手里这门没有张数够的更大牌(单张 / 对子能比;拖拉机和甩牌这里一律算压不过),
 *       要么没断门 / 断了门主牌不够张数。oppSideLeads = 对方领出的副牌墩数;oppFree = 其中白领的墩数;oppFreePts = 白领墩里的分(都归对方);
 *       oppLeadStolen = 对方领出的副牌墩被庄家队抢走(毙 / 压)的墩数。
 *   (4) 末墩 / 抠底:lastWin = 末墩谁赢(1 = 守方);kittyLoss = 守方赢末墩时 底分 × 倍数,否则 0;
 *   defTrickPts = 守方墩里的分(不含底),declTrickPts = 庄家队墩里的分。
 *
 * 结果 outcome(total, kittyPts, mult...)按庄家队视角:pts = 100 − 守方总分(含底 × 倍数);lv = (庄家队升级 − 守方升级) / 2;
 *   rew = rl3 学习器的回报 = (守方赢 ? −1 : 庄家升级数) + 0.008 × (200 − total)(同 lib.js utility,从庄家队看)。
 */
'use strict';
const K=require('../kernel.js');
const SUITC='SHDC';
const typeOfCode=x=>x[0]==='X'?(+x.slice(1)===15?52:53):SUITC.indexOf(x[0])*13+(+x.slice(1))-2;
const NAMES=['2','3','4','5','6','7','8','9','10','J','Q','K','A'];
const SUITSYM={S:'♠',H:'♥',D:'♦',C:'♣'};
function typeName(t){ if(t===52) return '小王'; if(t===53) return '大王'; return SUITSYM[SUITC[(t/13)|0]]+NAMES[t%13]; }

/* 从大到小数「连续持有」:list = 该门牌种按 ord 升序,cnt = 持有张数 */
function topRun(list,cnt){
  let n=0;
  for(let i=list.length-1;i>=0;i--){ const c=cnt[list[i]]; if(c===2) n+=2; else{ n+=c; break; } }
  return n;
}

function keptMetrics(handT,kittyT,ts,tr){
  const T=K.tbl(ts,tr), cnt=new Uint8Array(54);
  for(const t of handT) cnt[t]++;
  const m={voids:0,junk:0,junkCards:0,short:0,aces:0,ak:0,topPairs:0,masters:0,tLen:0,jokers:0,tTop:0,tMasters:0,tPairs:0,ptsKept:0,ptsBury:0,ptsKeptSide:0,
    sideLen:[0,0,0,0]};
  for(let s=0;s<4;s++){
    if(s===ts) continue;
    const list=T.sl[s];                       // 该门牌种,ord 升序(不含级牌 / 王)
    let len=0, pts=0; for(const t of list){ len+=cnt[t]; pts+=cnt[t]*T.pts[t]; }
    m.sideLen[s]=len; m.ptsKeptSide+=pts;
    if(len===0){ m.voids++; continue; }
    const top=list[list.length-1], second=list.length>1?list[list.length-2]:-1;
    const hasTop=cnt[top]>0;
    if(len<=2){ m.short++; if(!hasTop){ m.junk++; m.junkCards+=len; } }
    m.aces+=cnt[top];
    if(cnt[top]>0&&second>=0&&cnt[second]>0) m.ak++;
    if(cnt[top]===2) m.topPairs++;
    m.masters+=topRun(list,cnt);
  }
  const tl=T.sl[4];
  for(const t of tl){ const c=cnt[t]; m.tLen+=c; if(c===2) m.tPairs++; if(t>=52) m.jokers+=c; if(T.ord[t]>=12) m.tTop+=c; }
  m.tMasters=topRun(tl,cnt);
  for(const t of handT) m.ptsKept+=T.pts[t];
  for(const t of kittyT) m.ptsBury+=T.pts[t];
  return m;
}

/* ---- 打牌过程 ---- */
function canBeatLead(cnt,s,lead,T){          // 该座位(手里 cnt)在 s 门里有没有张数够、比领出更大的牌(只判单张 / 对子)
  if(lead.kind===0){ for(const t of T.sl[s]) if(cnt[t]>0&&T.ord[t]>lead.top) return true; return false; }
  if(lead.kind===1){ for(const t of T.sl[s]) if(cnt[t]===2&&T.ord[t]>lead.top) return true; return false; }
  return false;
}
function playMetrics(g){
  const ts=g.ts, tr=g.tr, D=g.declSeat, dt=D&1, T=K.tbl(ts,tr), eff=T.eff;
  const cnt=[0,1,2,3].map(s=>{ const a=new Uint8Array(54); for(const t of g.hands[s]) a[t]++; return a; });
  const trumpN=cnt.map(a=>{ let n=0; for(const t of T.sl[4]) n+=a[t]; return n; });
  const sufN=cnt.map(a=>{ const r=[0,0,0,0]; for(let s=0;s<4;s++) if(s!==ts) for(const t of T.sl[s]) r[s]+=a[t]; return r; });
  const m={tricks:g.tricks.length,declLeadTricks:0,declLeadFail:0,declLeadFailPts:0,oppLeadTricks:0,oppLedPts:0,oppEps:0,regainNever:0,
    oppSideLeads:0,oppFree:0,oppFreePts:0,oppLeadStolen:0,defTrickPts:0,declTrickPts:0,lastWin:0,kittyLoss:0};
  const runs=[], eps=[]; let curRun=0, curEp=0;
  for(let i=0;i<g.tricks.length;i++){
    const tk=g.tricks[i], pl=tk.plays, ld=pl[0], lt=ld.seat&1, wt=tk.winner&1;
    const n=ld.types.length, s=eff[ld.types[0]];
    if(lt===dt){
      m.declLeadTricks++; curRun++; if(curEp){ eps.push(curEp); curEp=0; }
      if(wt!==dt){ m.declLeadFail++; m.declLeadFailPts+=tk.pts; runs.push(curRun); curRun=0; }
    }else{
      m.oppLeadTricks++; m.oppLedPts+=tk.pts; curEp++;
      if(curRun){ runs.push(curRun); curRun=0; }
      if(s<4){
        m.oppSideLeads++;
        const cl=K.util.classifyT(ld.types,ts,tr);
        let can=false, stolen=false;
        for(let k=1;k<4;k++){
          const seat=pl[k].seat; if((seat&1)!==dt) continue;
          if(sufN[seat][s]===0&&trumpN[seat]>=n) can=true;
          else if(sufN[seat][s]>=n&&canBeatLead(cnt[seat],s,cl,T)) can=true;
        }
        if(wt===dt) stolen=true;
        if(!can){ m.oppFree++; m.oppFreePts+=tk.pts; }
        if(stolen) m.oppLeadStolen++;
      }
      if(wt===dt){ eps.push(curEp); curEp=0; }          // 对方领出却被庄家队赢走:出牌权回来了
    }
    if(wt===dt) m.declTrickPts+=tk.pts; else m.defTrickPts+=tk.pts;
    for(const p of pl) for(const t of p.types){
      cnt[p.seat][t]--; if(eff[t]===4) trumpN[p.seat]--; else sufN[p.seat][eff[t]]--;
    }
    if(i===0) m.firstRun=null;
  }
  if(curRun) runs.push(curRun);
  if(curEp){ eps.push(curEp); m.regainNever++; }
  // 第 1 段 = 从第 1 墩起的庄家队领出连续(第 1 墩一定庄家领)
  let fr=0; for(const tk of g.tricks){ if((tk.plays[0].seat&1)===dt){ fr++; if((tk.winner&1)!==dt) break; } else break; }
  m.firstRun=fr;
  m.runs=runs.length; m.meanRun=runs.length?runs.reduce((a,b)=>a+b,0)/runs.length:0; m.maxRun=runs.length?Math.max(...runs):0;
  m.oppEps=eps.length; m.regainMean=eps.length?eps.reduce((a,b)=>a+b,0)/eps.length:0; m.regainMax=eps.length?Math.max(...eps):0;
  const last=g.tricks[g.tricks.length-1]; m.lastWin=(last.winner&1)!==dt?1:0;
  m.kittyLoss=m.lastWin?g.kittyPts*g.mult:0;
  return m;
}

/* ---- 结果:庄家队视角 ---- */
const EPS=0.008;
function outcome(total,defendersWin){
  const ups=defendersWin?Math.floor((total-80)/40):(total===0?3:total<40?2:1);
  const decUp=defendersWin?0:ups, defUp=defendersWin?1+ups:0;
  return {total,pts:100-total,lv:(decUp-defUp)/2,rew:(defendersWin?-1:decUp)+EPS*(200-total),win:defendersWin?0:1};
}

/* ---- 真人牌谱 → g ---- */
function gameFromRecord(r){
  const ts=r.trump&&r.trump.suit?SUITC.indexOf(r.trump.suit):4, tr=r.trump.rank;
  const hands=r.initialHands.map(h=>h.map(typeOfCode));
  const tricks=r.tricks.map(t=>({plays:t.plays.map(p=>({seat:p.seat,types:p.cards.map(typeOfCode)})),winner:t.winner,pts:t.points}));
  return {ts,tr,declSeat:r.declSeat,hands,kitty:r.buried.map(typeOfCode),tricks,kittyPts:r.kittyPts||0,mult:r.mult||0};
}

/* ---- 专家规则扣底:从产品方的原则出发 ----
 * 目标:手牌留下的东西好 —— 能断的门断掉(断门 = 能毙),不留 1~2 张的零碎门,保住 A / A-K / 对子 / 主牌控制,分尽量不埋(除非主牌控制强)。
 * opt:{maxVoid(最多断几门,默认 2), ptsRule('never' 分一律不埋(断门也不埋带分的门) | 'strong' 主牌控制强才埋分 | 'light' 只肯埋一张 5 分 | 'free' 不管分), protectTop(不埋 A,默认 true),
 *      strongT(主牌控制强的判据:tMasters ≥ strongM 且 tLen ≥ strongLen)}
 * 做法:1) 枚举副牌花色的子集(≤ maxVoid 门,总张数 ≤ 8,门里没有 A,带分的门按 ptsRule),选「断门数多 → 张数少 → 分少」最好的;
 *       2) 剩下的名额逐张贪心:代价 = 牌的大小 + 主牌 / 分 / 拆对 / 拆 A-K 的惩罚 + 「把某门留成 1~2 张零碎」的惩罚 − 「把某门埋空」的奖励。 */
function expertBury(types33,ts,tr,opt){
  opt=Object.assign({maxVoid:2,ptsRule:'strong',protectTop:true,strongM:3,strongLen:9},opt||{});
  const T=K.tbl(ts,tr), cnt=new Uint8Array(54); for(const t of types33) cnt[t]++;
  const eff=T.eff, take=new Uint8Array(54);
  let tLen=0; for(const t of T.sl[4]) tLen+=cnt[t];
  const strong=topRun(T.sl[4],cnt)>=opt.strongM&&tLen>=opt.strongLen;
  const ptsOk=opt.ptsRule==='free'||(opt.ptsRule==='strong'&&strong);
  const suits=[]; for(let s=0;s<4;s++) if(s!==ts){
    const list=T.sl[s]; let len=0, pts=0; for(const t of list){ len+=cnt[t]; pts+=cnt[t]*T.pts[t]; }
    const top=list[list.length-1];
    suits.push({s,len,pts,hasTop:cnt[top]>0,list,top});
  }
  /* 1) 断门子集 */
  let best=null, bestKey=null;
  const nS=suits.length;
  for(let mask=1;mask<(1<<nS);mask++){
    const ch=[]; for(let i=0;i<nS;i++) if(mask>>i&1) ch.push(suits[i]);
    if(ch.length>opt.maxVoid) continue;
    let len=0, pts=0, ok=true;
    for(const x of ch){ if(x.len===0){ ok=false; break; } len+=x.len; pts+=x.pts; if(opt.protectTop&&x.hasTop) ok=false; if(x.pts>0&&!ptsOk&&!(opt.ptsRule==='light'&&x.pts<=5)) ok=false; }
    if(!ok||len>8) continue;
    const key=[ch.length,-len,-pts];
    if(!bestKey||key[0]>bestKey[0]||(key[0]===bestKey[0]&&(key[1]>bestKey[1]||(key[1]===bestKey[1]&&key[2]>bestKey[2])))){ best=ch; bestKey=key; }
  }
  let left=8;
  if(best) for(const x of best) for(const t of x.list){ take[t]=cnt[t]; left-=cnt[t]; }
  /* 2) 逐张贪心 */
  const sufLenAfter=s=>{ let n=0; for(const t of T.sl[s]) n+=cnt[t]-take[t]; return n; };
  while(left>0){
    let bt=-1, bc=1e9;
    for(let t=0;t<54;t++){
      if(cnt[t]-take[t]<=0) continue;
      const s=eff[t]; let c;
      if(s===4){ c=100+T.ord[t]*3+(t>=52?30:0); if(!strong) c+=20; }
      else{
        c=T.ord[t]*2;
        const pts=T.pts[t];
        if(pts>0) c+=ptsOk?pts*0.4:(opt.ptsRule==='light'&&pts===5?3:pts*6);
        const list=T.sl[s], top=list[list.length-1], second=list.length>1?list[list.length-2]:-1;
        if(opt.protectTop&&t===top) c+=60;
        if(t===second&&cnt[top]-take[top]>0) c+=8;                    // 拆 A-K
        if(cnt[t]-take[t]===2) c+=6;                                  // 拆对
        const len=sufLenAfter(s), hasTop=cnt[top]-take[top]>0;
        const after=len-1;
        if(after===0) c-=9;                                           // 埋空 = 断门
        else if(after<=2&&!hasTop) c+=(len>2?5:-1);                   // 留成 1~2 张零碎
        else if(len<=2&&!hasTop) c-=1;
      }
      if(c<bc){ bc=c; bt=t; }
    }
    if(bt<0) break;
    take[bt]++; left--;
  }
  const out=[]; for(let t=0;t<54;t++) for(let k=0;k<take[t];k++) out.push(t);
  return out;
}

/* ---- 小统计工具 ---- */
const mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:NaN;
const sd=a=>{ if(a.length<2) return 0; const m=mean(a); return Math.sqrt(a.reduce((x,y)=>x+(y-m)*(y-m),0)/(a.length-1)); };
const se=a=>sd(a)/Math.sqrt(Math.max(1,a.length));
function corr(x,y){ const mx=mean(x), my=mean(y); let sxy=0,sxx=0,syy=0; for(let i=0;i<x.length;i++){ sxy+=(x[i]-mx)*(y[i]-my); sxx+=(x[i]-mx)**2; syy+=(y[i]-my)**2; } return sxx>0&&syy>0?sxy/Math.sqrt(sxx*syy):0; }
/* 最小二乘(带截距),返回 {beta,se,t}。X: n × p(不含截距列)。高斯消元解正规方程 */
function ols(X,y){
  const n=X.length, p=X[0].length+1, A=[], b=new Array(p).fill(0);
  for(let i=0;i<p;i++) A.push(new Array(p).fill(0));
  for(let r=0;r<n;r++){ const row=[1,...X[r]]; for(let i=0;i<p;i++){ b[i]+=row[i]*y[r]; for(let j=0;j<p;j++) A[i][j]+=row[i]*row[j]; } }
  for(let i=0;i<p;i++) A[i][i]+=1e-9;
  const inv=invert(A); if(!inv) return null;
  const beta=inv.map(row=>row.reduce((s,v,j)=>s+v*b[j],0));
  let rss=0; for(let r=0;r<n;r++){ const row=[1,...X[r]]; const e=y[r]-row.reduce((s,v,i)=>s+v*beta[i],0); rss+=e*e; }
  const s2=rss/Math.max(1,n-p), sev=beta.map((_,i)=>Math.sqrt(Math.max(0,s2*inv[i][i])));
  return {beta,se:sev,t:beta.map((v,i)=>sev[i]>0?v/sev[i]:0)};
}
function invert(A){
  const n=A.length, M=A.map((r,i)=>[...r,...Array.from({length:n},(_,j)=>i===j?1:0)]);
  for(let c=0;c<n;c++){
    let p=c; for(let r=c+1;r<n;r++) if(Math.abs(M[r][c])>Math.abs(M[p][c])) p=r;
    if(Math.abs(M[p][c])<1e-12) return null;
    [M[c],M[p]]=[M[p],M[c]];
    const d=M[c][c]; for(let j=0;j<2*n;j++) M[c][j]/=d;
    for(let r=0;r<n;r++) if(r!==c){ const f=M[r][c]; if(f) for(let j=0;j<2*n;j++) M[r][j]-=f*M[c][j]; }
  }
  return M.map(r=>r.slice(n));
}

const A_KEYS=['voids','junk','junkCards','short','aces','ak','topPairs','masters','tLen','jokers','tTop','tMasters','tPairs','ptsKept','ptsBury','ptsKeptSide'];
const B_KEYS=['firstRun','runs','meanRun','maxRun','declLeadTricks','declLeadFail','declLeadFailPts','oppEps','regainMean','regainMax','regainNever','oppLeadTricks','oppLedPts',
  'oppSideLeads','oppFree','oppFreePts','oppLeadStolen','lastWin','kittyLoss','defTrickPts','declTrickPts'];

module.exports={K,SUITC,typeOfCode,typeName,keptMetrics,playMetrics,outcome,gameFromRecord,expertBury,topRun,mean,sd,se,corr,ols,A_KEYS,B_KEYS};

/* ---- 在网络扣底上做最小改动(产品方原则的两个「修补」)----
 * repairBury(types33,buryT,ts,tr,mode):
 *   mode 'junk':手里留下 1~2 张、没有该门 A、没有分的零碎副牌门 → 把这些牌换进底,换出的牌 = 原底里最没用的(非主、不是分、点数最小);
 *   mode 'void':在 'junk' 之后若手里一门都没断:找手里剩张数 ≤ 3、没有 A、剩下的分 ≤ 5 的副牌门,同样换进底把它断掉。
 * 条件不满足(换出的牌不够)就原样返回。 */
function repairBury(types33,buryT,ts,tr,mode){
  const T=K.tbl(ts,tr), cnt=new Uint8Array(54), bur=new Uint8Array(54);
  for(const t of types33) cnt[t]++; for(const t of buryT) bur[t]++;
  const kept=()=>{ const k=new Uint8Array(54); for(let t=0;t<54;t++) k[t]=cnt[t]-bur[t]; return k; };
  const outCands=()=>{ const o=[]; for(let t=0;t<54;t++) if(bur[t]>0&&T.eff[t]!==4&&T.pts[t]===0) for(let k=0;k<bur[t];k++) o.push(t); return o.sort((a,b)=>T.ord[a]-T.ord[b]||a-b); };
  const sufInfo=()=>{ const k=kept(), r=[]; for(let s=0;s<4;s++){ if(s===ts) continue; const list=T.sl[s]; let len=0,pts=0; for(const t of list){ len+=k[t]; pts+=k[t]*T.pts[t]; } r.push({s,len,pts,hasTop:k[list[list.length-1]]>0,list,k}); } return r; };
  const swapIn=(suit)=>{                // 把该门手里剩的牌全部换进底,换出同样张数的低牌(不从这一门里换出)
    const need=suit.len, oc=outCands().filter(t=>T.eff[t]!==suit.s); if(oc.length<need) return false;
    const out=oc.slice(0,need); // 按 ord 升序:换出最低的
    for(const t of out) bur[t]--;
    for(const t of suit.list) for(let q=0;q<suit.k[t];q++) bur[t]++;
    return true; };
  let changed=false;
  for(const x of sufInfo()) if(x.len>=1&&x.len<=2&&!x.hasTop&&x.pts===0){ const cur=sufInfo().find(y=>y.s===x.s); if(cur.len>=1&&cur.len<=2&&swapIn(cur)) changed=true; }
  if(mode==='void'){
    const inf=sufInfo();
    if(!inf.some(x=>x.len===0)){
      const c=inf.filter(x=>x.len>=1&&x.len<=3&&!x.hasTop&&x.pts<=5).sort((a,b)=>a.len-b.len||a.pts-b.pts)[0];
      if(c&&swapIn(c)) changed=true;
    }
  }
  if(!changed) return buryT.slice().sort((a,b)=>a-b);
  const out=[]; for(let t=0;t<54;t++) for(let k=0;k<bur[t];k++) out.push(t);
  return out;
}
module.exports.repairBury=repairBury;
