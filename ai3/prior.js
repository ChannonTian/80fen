/* ai3/prior.js —— 打牌网络的「公开信息先验」输入(2b-prior):只从演员特征行 S(feat.js stateFeat)算,和 ai3/rl/belief4.py prior_probs 同一套做法。
 *   每种牌(规范牌槽)「没见过的张数」U 分到 4 个位置:下家 / 对家 / 上家 / 底;位置容量 = 该家剩余手牌(25 − 已出完的墩里出的 − 本墩已出的)、底 8 张
 *   (自己是庄家时底已知 → 底不是位置、容量 0);某家已暴露断门(S 的 void 段,有效花色,主 = 4)→ 该家不可能有这门的牌。
 *   在「可能」格子上做 Sinkhorn(先列:位置容量,再行:U,共 ITERS 轮)得到期望张数 E[位置][牌槽](0..2)。
 *   输出量化成 Uint8:q = round(E × 125)(0..250),网络输入 = q × PSCALE(1/125)。顺序同全知 O:位置 × 54。
 *   fill(S, off):读 S[0..656),写 S[off..off+216)(网络带 prior 时 S 缓冲区是 656 + 216 长)。 */
'use strict';
const PD=216, PQ=125, PSCALE=1/PQ, ITERS=60;
const O_PLAYED=54, O_TRICK=270, O_UNSEEN=432, O_VOID=540, O_SC=614;
const E=new Float64Array(PD), U=new Float64Array(54), CAP=new Float64Array(4), EL=new Uint8Array(PD);
const EFF_T=new Uint8Array(54), EFF_N=new Uint8Array(54);       // 有主 / 无主时每个规范牌槽的有效花色
for(let t=0;t<54;t++){ EFF_N[t]=t<48?(t/12)|0:4; EFF_T[t]=t<12?4:EFF_N[t]; }
/* 期望张数(Float64,未量化)写进 E,返回 E。info(可选对象)回填 U / cap / elig 供自检。 */
function expect(S,info){
  const isDecl=S[O_SC+1]===250, eff=S[O_SC]===250?EFF_N:EFF_T;
  for(let t=0;t<54;t++) U[t]=S[O_UNSEEN+t];
  for(let r=1;r<4;r++){ let n=0; const p=O_PLAYED+r*54, q=O_TRICK+(r-1)*54; for(let t=0;t<54;t++) n+=S[p+t]+S[q+t]; CAP[r-1]=25-n; }
  CAP[3]=isDecl?0:8;
  for(let r=0;r<3;r++){ const vb=O_VOID+(r+1)*5, ok=CAP[r]>0;
    for(let t=0;t<54;t++) EL[r*54+t]=(ok&&!S[vb+eff[t]])?1:0; }
  for(let t=0;t<54;t++) EL[162+t]=isDecl?0:1;
  for(let l=0;l<4;l++){ const c=Math.max(CAP[l],0); for(let t=0;t<54;t++) E[l*54+t]=EL[l*54+t]?U[t]*c:0; }
  for(let it=0;it<ITERS;it++){
    for(let l=0;l<4;l++){ let s=0; for(let t=0;t<54;t++) s+=E[l*54+t]; const f=s>0?CAP[l]/Math.max(s,1e-12):0; for(let t=0;t<54;t++) E[l*54+t]*=f; }
    for(let t=0;t<54;t++){ const s=E[t]+E[54+t]+E[108+t]+E[162+t]; const f=s>0?U[t]/Math.max(s,1e-12):0; E[t]*=f; E[54+t]*=f; E[108+t]*=f; E[162+t]*=f; }
  }
  if(info){ info.U=Array.from(U); info.cap=Array.from(CAP); info.elig=Uint8Array.from(EL); info.isDecl=isDecl; }
  return E;
}
function fill(S,off){
  expect(S);
  for(let i=0;i<PD;i++){ let q=Math.round(E[i]*PQ); S[off+i]=q>250?250:q<0?0:q; }
  return S;
}
module.exports={PD,PQ,PSCALE,ITERS,expect,fill};
