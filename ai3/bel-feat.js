/* ai3/bel-feat.js —— 读牌网络(belief net)的特征:唯一来源(训练数据生成、Node 推理、以后的浏览器都用这一份)。
 *   tokens(st,tk)                 —— 出牌 token:一手牌一个,与观察座位无关(整局只存一次);tk={meta:Uint8Array(TOKB*128),cards:Uint8Array(160),n,nc}
 *   position(st,me,pins,W,tk,out) —— 座位 me 的静态特征 + 掩码(+ 真实标签,st 是真实状态时);W = 已 prep(st,me,pins,{nopair:true}) 的 eg-worlds
 *   expandTokens / 常量:模型输入的展开规则(Python bel-train.py 与 bel-net.js 逐位一致)。
 * 所有量都是小整数(uint8 可存),缩放在模型里用固定常数。 */
'use strict';
const K=require('./kernel.js'), F=require('./feat.js');

/* ---- token 元数据布局(每手牌 TOKB 字节) ---- */
const TOKB=16;
const M={SEAT:0,ISLEAD:1,POS:2,LED:3,LEADN:4,LEADPAIRS:5,LEADKIND:6,WINB:7,PTSB:8,PTSIN:9,FOLLOW:10,BECOMES:11,TRICK:12,HANDB:13,DECL:14,NC:15};
/* DECL 字节:bit0 = 本人是庄家,bit1 = 本人在庄家队。WINB:0 无 / 1 = 当前最大的是本人的搭档 / 2 = 是本人的对手。
 * FOLLOW:0 领出 / 1 跟满领出花色 / 2 部分跟 / 3 完全没有领出花色且不全是主 / 4 完全没有领出花色且全是主(毙)。 */
const TD=91;                                          // 展开后的 token 维数

/* ---- 静态特征布局(uint8) ---- */
const S_HAND=0, S_FREE=54, S_SEAT=108, S_SEATSZ=65;   // 每个别家:hn(1) 断门(5) 没对子(5) 钉住(54)
const S_PINKIT=S_SEAT+3*S_SEATSZ;                     // 303
const S_HASKIT=S_PINKIT+54, S_MEDECL=S_HASKIT+1, S_DECLREL=S_MEDECL+1, S_TRICK=S_DECLREL+4, S_PTSMY=S_TRICK+1, S_PTSOPP=S_PTSMY+1, S_MYHN=S_PTSOPP+1;
const S_NOTR=S_MYHN+1, S_LEVEL=S_NOTR+1;               // 无主标志;级牌 one-hot(级−2,13 维;规范槽里级牌固定在 48..51,但牌面点数的位置要靠级知道)
const SD=S_LEVEL+13;                                  // 381
/* 静态特征进模型前的缩放(逐维常数) */
const SSCALE=new Float32Array(SD).fill(1);
for(let j=0;j<3;j++) SSCALE[S_SEAT+j*S_SEATSZ]=1/25;
SSCALE[S_TRICK]=1/25; SSCALE[S_PTSMY]=1/100; SSCALE[S_PTSOPP]=1/100; SSCALE[S_MYHN]=1/25;

const SX=K.newState(), BUF=new Uint8Array(64), CT=new Uint8Array(54);
const INV=new Map();
function invSlot(ts,tr){
  const key=ts*16+tr; let v=INV.get(key); if(v) return v;
  const slot=F.slotTab(ts,tr).slot; v=new Uint8Array(54); for(let t=0;t<54;t++) v[slot[t]]=t;
  INV.set(key,v); return v;
}
function newTokens(){ return {meta:new Uint8Array(TOKB*128),cards:new Uint8Array(160),n:0,nc:0}; }
function countPlays(st){ let n=0; for(let p=0;p<st.logLen;p+=2+st.log[p+1]) n++; return n; }

/* 把 st.log 里的每手牌变成 token(不看任何手牌:只用出牌日志、主花色 / 级、庄家) */
function tokens(st,tk){
  const T=st.tbl, eff=T.eff, pts=T.pts, tab=F.slotTab(st.ts,st.tr), slot=tab.slot, cs=tab.cs, decl=st.declarer, lg=st.log;
  K.setTrump(SX,st.ts,st.tr);
  const hc=[25,25,25,25], meta=tk.meta, cards=tk.cards;
  let p=0, i=0, nc=0, tpts=0, win=0, ledC=0, lN=0, lP=0, lK=0;
  while(p<st.logLen){
    const sd=lg[p], n=lg[p+1], pos=i&3, o=i*TOKB;
    BUF[0]=n; for(let k=0;k<n;k++) BUF[1+k]=lg[p+2+k];
    let pin=0;
    for(let k=0;k<n;k++){ if(++CT[lg[p+2+k]]===2) pin++; }
    for(let k=0;k<n;k++) CT[lg[p+2+k]]=0;
    let pp=0, inLed=0, nTr=0;
    for(let k=0;k<n;k++){ const t=lg[p+2+k]; pp+=pts[t]; cards[nc+k]=slot[t]; }
    let winB=0;
    if(pos===0){
      K.describeLead(SX,BUF,1,n); SX.trickBuf.set(BUF.subarray(1,1+n),0); SX.trickLen[0]=n; SX.trickSeat[0]=sd;
      ledC=SX.leadSuit===4?4:cs[SX.leadSuit]; lN=n; lP=pin; lK=SX.leadKind; tpts=0; win=sd;
    } else winB=((win^sd)&1)===0?1:2;
    SX.nPlays=pos; SX.cur=sd;
    const w=K.peekWinner(SX,BUF,0);
    let ft=0;
    if(pos>0){
      for(let k=0;k<n;k++){ const e=eff[lg[p+2+k]]; if(e===SX.leadSuit) inLed++; if(e===4) nTr++; }
      ft=inLed===n?1:inLed>0?2:(nTr===n?4:3);
    }
    meta[o+M.SEAT]=sd; meta[o+M.ISLEAD]=pos===0?1:0; meta[o+M.POS]=pos; meta[o+M.LED]=ledC; meta[o+M.LEADN]=lN; meta[o+M.LEADPAIRS]=lP; meta[o+M.LEADKIND]=lK;
    meta[o+M.WINB]=winB; meta[o+M.PTSB]=tpts; meta[o+M.PTSIN]=pp; meta[o+M.FOLLOW]=ft; meta[o+M.BECOMES]=w===sd?1:0;
    meta[o+M.TRICK]=i>>2; meta[o+M.HANDB]=hc[sd]; meta[o+M.DECL]=(sd===decl?1:0)|(((sd^decl)&1)===0?2:0); meta[o+M.NC]=n;
    hc[sd]-=n; tpts+=pp; win=w; nc+=n;
    p+=2+n; i++;
  }
  tk.n=i; tk.nc=nc;
  return tk;
}
/* 完整墩的得分:返回 [队0 得分, 队1 得分](队 = 座位 & 1),只数 tokens 前 nTok 手里已打完的墩;墩赢家 = 该墩最后一个「成为当前最大」的出牌 */
function teamPts(meta,nTok,out){
  out[0]=0; out[1]=0;
  for(let tr=0;(tr+1)*4<=nTok;tr++){
    let w=0, s=0;
    for(let k=0;k<4;k++){ const o=(tr*4+k)*TOKB; if(meta[o+M.BECOMES]) w=meta[o+M.SEAT]; s+=meta[o+M.PTSIN]; }
    out[w&1]+=s;
  }
  return out;
}

/* 静态特征 + 掩码(+ 标签)。st:内核状态(真实,或只要别家手牌无关:标签只在 out.label 非空时用到 st 的真实手牌),
 * tk:tokens() 的结果(前缀:nTok = 此刻日志里的出牌数,默认 countPlays(st)),W:已 prep 的 eg-worlds。
 * out:{stat:Uint8Array(SD),mask:Uint8Array(216),label?:Uint8Array(216)}(槽 = 规范牌槽*4 + 位置 0 下家 1 对家 2 上家 3 底) */
const TP=[0,0];
function position(st,me,pins,W,tk,out,nTok){
  if(nTok===undefined) nTok=countPlays(st);
  const tab=F.slotTab(st.ts,st.tr), slot=tab.slot, cs=tab.cs, eff=st.tbl.eff, decl=st.declarer, S=out.stat;
  S.fill(0); out.mask.fill(0);
  for(let t=0;t<54;t++) if(st.hand[me*54+t]) S[S_HAND+slot[t]]=st.hand[me*54+t];
  for(const t of W.free) S[S_FREE+slot[t]]++;
  for(let j=0;j<3;j++){
    const s=W.seats[j], b=S_SEAT+j*S_SEATSZ;
    S[b]=st.hn[s];
    for(let g=0;g<5;g++){ const cg=g===4?4:cs[g]; if(g===st.ts) continue; if(!(W.allow[g]>>j&1)) S[b+1+cg]=1; if(W.np&&W.np[s*5+g]) S[b+6+cg]=1; }
    for(const t of W.fixed[j]) S[b+11+slot[t]]++;
  }
  for(const t of W.fixed[3]) S[S_PINKIT+slot[t]]++;
  S[S_HASKIT]=W.hasKit?1:0; S[S_MEDECL]=me===decl?1:0; S[S_DECLREL+((decl-me)&3)]=1; S[S_TRICK]=nTok>>2;
  teamPts(tk.meta,nTok,TP);
  S[S_NOTR]=st.ts===4?1:0; S[S_LEVEL+st.tr-2]=1;
  S[S_PTSMY]=Math.min(255,TP[me&1]); S[S_PTSOPP]=Math.min(255,TP[(me&1)^1]); S[S_MYHN]=st.hn[me];
  // 掩码
  for(let t=0;t<54;t++){ const g=eff[t], c=slot[t];
    for(let j=0;j<4;j++) if((W.allow[g]>>j&1)&&W.cap[j]>0) out.mask[c*4+j]=1; }
  if(out.label){
    const L=out.label; L.fill(0);
    for(let j=0;j<4;j++){
      if(j===3&&!W.hasKit) break;
      const fx=new Uint8Array(54); for(const t of W.fixed[j]) fx[t]++;
      for(let t=0;t<54;t++){ const c=(j<3?st.hand[W.seats[j]*54+t]:st.kitty[t])-fx[t]; if(c>0) L[slot[t]*4+j]=c; }
    }
  }
  return out;
}
function newPosOut(withLabel){ return {stat:new Uint8Array(SD),mask:new Uint8Array(216),label:withLabel?new Uint8Array(216):null}; }

/* 展开一个 token(元数据 + 牌槽列表)成模型输入向量 x(TD 维,Float32Array,先清零)。me = 观察座位。
 * 布局:0..3 相对座位 one-hot((seat−me)&3)|4 在我方(相对座位偶数)|5..58 牌槽计数|59 领出|60..63 墩内位置|64..68 领出花色|69 领出张数/12|70 领出对数/6
 *  |71..74 领出牌型|75..77 当前最大(无 / 搭档 / 对手)|78 桌上分/100|79 本手分/50|80..84 跟牌类型|85 成为最大|86 墩序/25|87 出牌前手牌数/25|88 庄家|89 庄家队|90 本手张数/12 */
function expandToken(meta,o,cards,co,me,x,xo){
  const rel=(meta[o+M.SEAT]-me)&3;
  for(let k=0;k<TD;k++) x[xo+k]=0;
  x[xo+rel]=1; x[xo+4]=(rel&1)===0?1:0;
  const nc=meta[o+M.NC]; for(let k=0;k<nc;k++) x[xo+5+cards[co+k]]++;
  x[xo+59]=meta[o+M.ISLEAD]; x[xo+60+meta[o+M.POS]]=1; x[xo+64+meta[o+M.LED]]=1;
  x[xo+69]=meta[o+M.LEADN]/12; x[xo+70]=meta[o+M.LEADPAIRS]/6; x[xo+71+meta[o+M.LEADKIND]]=1;
  x[xo+75+meta[o+M.WINB]]=1; x[xo+78]=meta[o+M.PTSB]/100; x[xo+79]=meta[o+M.PTSIN]/50; x[xo+80+meta[o+M.FOLLOW]]=1; x[xo+85]=meta[o+M.BECOMES];
  x[xo+86]=meta[o+M.TRICK]/25; x[xo+87]=meta[o+M.HANDB]/25; const d=meta[o+M.DECL]; x[xo+88]=d&1; x[xo+89]=(d>>1)&1; x[xo+90]=nc/12;
}

module.exports={TOKB,M,TD,SD,SSCALE,S:{HAND:S_HAND,FREE:S_FREE,SEAT:S_SEAT,SEATSZ:S_SEATSZ,PINKIT:S_PINKIT,HASKIT:S_HASKIT,MEDECL:S_MEDECL,DECLREL:S_DECLREL,TRICK:S_TRICK,PTSMY:S_PTSMY,PTSOPP:S_PTSOPP,MYHN:S_MYHN,NOTR:S_NOTR,LEVEL:S_LEVEL},
  invSlot,newTokens,countPlays,tokens,teamPts,position,newPosOut,expandToken};
