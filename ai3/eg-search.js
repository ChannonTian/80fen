/* ai3/eg-search.js —— 收官搜索(PIMC)的一站式入口:测试版 nn 引擎(engines/build-nn.js 打包进浏览器)和验收尺子(test/ai-h2h.js 的 PNET …:eg=)共用。
 *   const ES=require('./eg-search.js');
 *   const S=ES.create({roll:<推演用 NetPolicy,独立实例>,kodds:<ai3/kitty-odds.json 的 odds>,mode:1|2|3|4,bel:<读牌网络,3 / 4 档要>});
 *   在内核状态 st 上(轮到 st.cur)刚用 pol 选完一手(pol.choose 之后 pol.sc / pol.buf / K.pos 还有效;i = 选中的下标,n = pol.lastN):
 *   const r=S.pick(st,pol,i,n,pins);   // null = 不搜(手里 > N 张 / 只有 1 个候选);否则 {ts:[牌种…],b,gain,ms}(b = 0 → 网络首选)
 *   pins=ES.pinsOf({declLog,trump,declSeat,levels,dealerKnown})   // 亮主亮出的牌,按座位钉(4 × Uint8Array(54));见 pinsOf
 * 档位(mode):1 = npkw(底牌按庄家扣法 + 「没对子」),2 = npkw-P0.1-H12(再按别家 ≤ 12 张时的出牌似然放软加权);
 *   3 = bn(猜牌改按读牌网络 ai3/bel-net.js 出的落点概率,create 要给 o.bel),4 = bn-T0.8(网络 logits 温度 0.8,更集中);没给 o.bel 直接抛错。
 *   5 = bn 且手里 ≤ 12 张就搜(v0.8.10 起;读牌 v2 让 9~12 张猜得够准,放宽才划算,见 docs/notes/ai-progress.md 12-23)。
 *   除 5 档外都是手里 ≤ 8 张;都是网络前 4 个候选、16 个世界、配对差 > 1 个标准误才改判(ai3/rl/eval-egsearch.js 量过的配置,数字见 docs/notes/ai-progress.md 12-15)。
 * 随机数种子按局面算(seedOf:出牌记录 + 座位),同一局面同一结果 —— 浏览器和 Node 逐手可对账。
 * 这里不引 ai3/rl/lib.js(它要 fs);L 垫片与它同口径:evalPolicy = pol.choose 的候选 / 特征 / 先验 / 前向,utility 同 EPS。 */
'use strict';
const K=require('./kernel.js');
const EPS=0.008;                                     // = ai3/rl/lib.js EPS = 80fen-test.html AIP.egPointsEps
const L={
  evalPolicy(pol,st){ pol.choose(st); return pol.lastN; },
  argmax(sc,n){ let b=0; for(let i=1;i<n;i++) if(sc[i]>sc[b]) b=i; return b; },
  utility(sc,myTeam,declTeam){
    const dw=sc.defendersWin, ups=sc.ups;
    const gain=dw?(declTeam===myTeam?0:1+ups):(declTeam===myTeam?ups:0);
    const lose=dw&&declTeam===myTeam?1:0;
    const myPts=declTeam===myTeam?(200-sc.total):sc.total;
    return gain-lose+EPS*myPts;
  },
};
const SPEC={1:'npkw',2:'npkw-P0.1-H12',3:'bn',4:'bn-T0.8',5:'bn'}, NOF={5:12};   // NOF:该档手里 ≤ 几张才搜(默认 8)
const now=()=>typeof performance!=='undefined'?performance.now():Date.now();

/* 局面 → 种子:出牌记录(座位、张数、牌种)+ 座位 + 庄家 + 主,FNV-1a */
function seedOf(st,seat){
  let h=2166136261;
  const mix=x=>{ h^=x&255; h=Math.imul(h,16777619); };
  mix(seat); mix(st.declarer); mix(st.ts); mix(st.tr);
  for(let p=0;p<st.logLen;p++) mix(st.log[p]);
  for(let t=0;t<54;t++) if(st.hand[seat*54+t]) mix(t*3+st.hand[seat*54+t]);
  return (h>>>0)&0x7fffffff;
}

/* 亮主亮出的牌(口径同 ai3/bury-search.js pinsFromLog,declSeat 不排除):
 *   级牌的点数 = dealerKnown ? 主的级数 : 亮牌者那队的级数(levels[座位 % 2]);
 *   没给 levels 且不是 dealerKnown 时,只钉与庄家同队的(他们的级数 = 主的级数),另一队跳过 —— 宁可不钉,不钉错。
 *   王:strength 3 = 小王对(52),4 = 大王对(53)。 */
function pinsOf(o){
  const pins=[0,1,2,3].map(()=>new Uint8Array(54));
  const tr=o.trump, lv=o.levels, dk=!!o.dealerKnown;
  for(const e of o.declLog||[]){
    if(!e||e.seat==null||e.seat<0||e.seat>3) continue;
    let t=-1, n=0;
    if(e.suit===null||e.suit===undefined||e.suit==='X'){ if(e.strength>=4){ t=53; n=2; } else if(e.strength===3){ t=52; n=2; } }
    else{
      let rank;
      if(dk) rank=tr.rank;
      else if(lv&&lv.length===2) rank=lv[e.seat%2];
      else if(o.declSeat!=null&&e.seat%2===o.declSeat%2) rank=tr.rank;
      else continue;
      const s='SHDC'.indexOf(e.suit); if(s<0||!(rank>=2&&rank<=14)) continue;
      t=s*13+rank-2; n=e.strength>=2?2:1;
    }
    if(t>=0&&pins[e.seat][t]<n) pins[e.seat][t]=n;
  }
  return pins;
}

function create(o){
  const mode=o.mode||1, N=o.N||NOF[mode]||8, KC=o.K||4;
  if(!SPEC[mode]) throw new Error('eg-search: 未知档位 '+mode);
  if(/^bn/.test(SPEC[mode])&&!o.bel) throw new Error('eg-search: 档位 '+mode+'('+SPEC[mode]+')要读牌网络 o.bel');
  const PS=require('./eg-pimc.js').create({L,K,roll:o.roll,buryNet:null,W:o.W||16,z:o.z===undefined?1:o.z,kodds:o.kodds,bel:o.bel});
  const OPT=PS.parse(SPEC[mode]);
  const S={mode,PS,stat:{n:0,chg:0,ms:0,skip:0,ess:0}};
  S.pick=function(st,pol,i,n,pins){
    const seat=st.cur;
    if(!(n>1)||st.hn[seat]>N) return null;
    const sc=pol.sc;
    const ord=[]; for(let j=0;j<n;j++) ord.push(j);
    ord.sort((a,b)=>sc[b]-sc[a]||a-b);
    if(ord[0]!==i&&sc[ord[0]]!==sc[i]){ S.stat.skip++; return null; }   // 首选不是 argmax(不该发生):不搜
    if(ord[0]!==i){ const k=ord.indexOf(i); ord[k]=ord[0]; ord[0]=i; }   // 同分时以网络实际选的那手为首选
    const cands=ord.slice(0,KC).map(j=>{ const p=K.pos[j], ln=pol.buf[p]; return pol.buf.slice(p,p+1+ln); });   // 先拷出来:推演会改 K.pos
    const t0=now(), rs=seedOf(st,seat);
    const r=PS.choose(st,seat,cands,pins,OPT,rs,S.stat);
    const ms=now()-t0;
    S.stat.n++; S.stat.ms+=ms; if(r.b) S.stat.chg++;
    return {ts:Array.from(cands[r.b].subarray(1)),b:r.b,gain:r.gain,ms};
  };
  return S;
}
module.exports={create,pinsOf,seedOf,L,SPEC,NOF};
