/* ai3/bury-feat.js —— 扣底网络的特征(数据导出 / 训练导出 / 推理共用这一份)。
 * 一次扣底 = 庄家 33 张里逐张挑 8 张(自回归 8 步)。每一步:
 *   局面 S(SD 维):手里 33 张按「相对主」的牌槽(feat.js slotTab:有主时主花色排第一,其余按 S H D C;牌槽 54 = 4 门 × 12 + 4 个级牌槽 + 小王 + 大王)的张数 H、
 *     已挑的张数 X、级数 one-hot、无主标志、已挑几张 one-hot、5 个有效花色组(4 门 + 主)各自的剩余张数 / 剩余分 / 原始张数 / 原始分;
 *   候选 = 还剩的**不同牌种**(牌槽升序),每个 CD 维:牌槽 one-hot + 剩几张 + 原本是不是一对 + 是否已挑过 + 是否主 + 分 + 所在组的剩余 / 原始张数 + 组剩余分 +
 *     组内大小位置 + 组内比它大 / 小的剩余张数 + 是不是组内最大 + 「埋完它这门就断」+ 相邻对子数。
 * 全部整数行(Uint8),每维的反量化系数在 SSCALE / CSCALE。无主时 4 门平权(组 0..3),有主时组 0 空(主花色并进主组 4)。 */
'use strict';
const F=require('./feat.js');
const SUITC='SHDC';
const O_H=0, O_X=54, O_LV=108, O_NT=121, O_K=122, O_GL=130, O_GP=135, O_GL0=140, O_GP0=145, SD=150, CD=69;
const SSCALE=new Float32Array(SD).fill(1), CSCALE=new Float32Array(CD).fill(1);
for(let i=0;i<5;i++){ SSCALE[O_GL+i]=1/12; SSCALE[O_GL0+i]=1/12; SSCALE[O_GP+i]=1/30; SSCALE[O_GP0+i]=1/30; }
CSCALE[59]=1/10; CSCALE[60]=1/12; CSCALE[61]=1/12; CSCALE[62]=1/30; CSCALE[63]=1/15; CSCALE[64]=1/12; CSCALE[65]=1/12;

/* 牌槽 → 有效花色组(0..3 门,4 主)/ 组内大小位次。两种形状:有主(T)/ 无主(N) */
const SHAPE=[null,null];
function shape(nt){
  let s=SHAPE[nt?1:0]; if(s) return s;
  const gid=new Uint8Array(54), pw=new Uint8Array(54), grp=[[],[],[],[],[]];
  for(let sl=0;sl<54;sl++){
    let g, p;
    if(sl<48){ const c=(sl/12)|0; p=sl%12; g=(!nt&&c===0)?4:c; }
    else if(sl<52){ g=4; p=(!nt&&sl===48)?13:12; }
    else { g=4; p=sl===52?14:15; }
    gid[sl]=g; pw[sl]=p; grp[g].push(sl);
  }
  s={gid,pw,grp}; SHAPE[nt?1:0]=s; return s;
}
const INV=new Map();
function inverse(ts,level){
  const key=ts*16+level; let t=INV.get(key); if(t) return t;
  const slot=F.slotTab(ts,level).slot; t=new Uint8Array(54); for(let ty=0;ty<54;ty++) t[slot[ty]]=ty;
  INV.set(key,t); return t;
}

/* 一次扣底的上下文。types:33 张的牌种(id%54);ts:0..3 = SHDC,4 = 无主;level:主牌级数(2..14) */
function mkCtx(types,ts,level){
  const tab=F.slotTab(ts,level), nt=ts>=4, sh=shape(nt);
  const H=new Uint8Array(54), X=new Uint8Array(54);
  for(const t of types) H[tab.slot[t]]++;
  const c={ts,level,nt,tab,sh,pts:tab.pts,inv:inverse(ts,level),H,X,k:0,cslot:new Uint8Array(54),
    gl0:new Uint8Array(5),gp0:new Uint8Array(5)};
  for(let sl=0;sl<54;sl++) if(H[sl]){ const g=sh.gid[sl]; c.gl0[g]+=H[sl]; c.gp0[g]+=H[sl]*tab.pts[sl]; }
  return c;
}
/* 当前一步的局面行 S(SD)+ 候选行 C(nc*CD)。返回候选数 nc,候选的牌槽在 c.cslot[0..nc) */
function step(c,S,C){
  const {H,X,sh,pts,gl0,gp0}=c, gid=sh.gid, pw=sh.pw;
  S.fill(0,0,SD);
  const gl=[0,0,0,0,0], gp=[0,0,0,0,0], R=new Uint8Array(54);
  for(let sl=0;sl<54;sl++){ S[O_H+sl]=H[sl]; S[O_X+sl]=X[sl]; const r=H[sl]-X[sl]; R[sl]=r; if(r){ gl[gid[sl]]+=r; gp[gid[sl]]+=r*pts[sl]; } }
  S[O_LV+c.level-2]=1; S[O_NT]=c.nt?1:0; S[O_K+Math.min(c.k,7)]=1;
  for(let g=0;g<5;g++){ S[O_GL+g]=gl[g]; S[O_GP+g]=gp[g]; S[O_GL0+g]=gl0[g]; S[O_GP0+g]=gp0[g]; }
  let nc=0;
  for(let sl=0;sl<54;sl++){
    const r=R[sl]; if(!r) continue;
    const o=nc*CD, g=gid[sl], p=pw[sl];
    C.fill(0,o,o+CD);
    C[o+sl]=1; C[o+53+r]=1;                          // 54:r==1  55:r==2
    C[o+56]=H[sl]===2?1:0; C[o+57]=X[sl]; C[o+58]=g===4?1:0; C[o+59]=pts[sl];
    C[o+60]=gl[g]; C[o+61]=gl0[g]; C[o+62]=gp[g]; C[o+63]=p;
    let hi=0, lo=0;
    for(const u of sh.grp[g]){ const ru=R[u]; if(!ru||u===sl) continue; if(pw[u]>p) hi+=ru; else if(pw[u]<p) lo+=ru; }
    C[o+64]=hi; C[o+65]=lo; C[o+66]=hi===0?1:0; C[o+67]=gl[g]===r?1:0;
    if(g<4&&H[sl]===2){ let a=0; if(sl>0&&gid[sl-1]===g&&H[sl-1]===2) a++; if(sl<53&&gid[sl+1]===g&&H[sl+1]===2) a++; C[o+68]=a; }
    c.cslot[nc++]=sl;
  }
  return nc;
}
/* 选了第 i 个候选(牌槽 cslot[i]) */
function take(c,i){ c.X[c.cslot[i]]++; c.k++; }

module.exports={SD,CD,SSCALE,CSCALE,mkCtx,step,take,shape,inverse,SUITC};
