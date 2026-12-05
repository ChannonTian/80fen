/* ai3/bid-feat.js —— 亮主网络的特征(数据导出 / 训练导出 / 推理共用这一份)。
 * 一个决策 = 引擎 aiDeclDecide 在一个调用点上的「裸判断」(不含界面的骰子):不动 / 亮哪个 / 加固。
 *   局面 S:已发到手的牌(每门 17 维:13 个点数的张数 + 级牌张数 one-hot + 非级牌门长;大小王张数;级牌总数)、已发张数、此刻是否「到点复判」(now)、
 *     主牌级数、双方队伍级数、各自是否撞关卡、有没有定庄 / 庄家与先手相对我的座位、当前亮主(无 / 我 / 队友 / 对手 + 强度 + 花色)、是否发生过造反。
 *   候选:[不动] + 合法选项(D.legal():含加固项 re),每个候选:是否不动、花色 one-hot(S H D C 无主)、强度 one-hot、是否加固、是否压别人、花色是否同当前亮主、
 *     是否「有对却亮单张」、该花色那一门的 17 维拷贝、强度比当前高几档。
 * 花色置换增广:局面里 4 门的块、当前亮主花色 one-hot 的前 4 位、候选花色 one-hot 的前 4 位同步换位(layout() 给出下标),标签不变。
 * 全部整数行(Uint8),反量化系数在 SSCALE / CSCALE。 */
'use strict';
const SUITC='SHDC', PS=17, GATES=[2,5,10,13];
let SD=0; const SSCALE=[]; const OFF={};
const field=(name,len,scale)=>{ OFF[name]=SD; for(let i=0;i<len;i++) SSCALE.push(scale||1); SD+=len; };
{ OFF.suit=0; for(let s=0;s<4;s++) for(let j=0;j<PS;j++) SSCALE.push(j===16?1/12:1); SD=4*PS; }     // 4 门 × 17(最后一维是门长)
field('bj',3); field('sj',3); field('nLevel',1,1/8);
field('dealt',1,1/250); field('nvis',1,1/250); field('now',1);
field('rank',13); field('myLv',13); field('oppLv',13); field('myGate',1); field('oppGate',1);
field('dealerKnown',1); field('dealerRel',4); field('firstRel',4);
field('curKind',4); field('curStr',4); field('curSuit',5); field('rebel',1);
/* 候选特征版本:v2 = 32 维(纯局面);v3 = 40 维 = v2 + 引擎提示 8 维(见 ai3/bid-hints.js,rec.hints)。manifest 里 featVer 标版本,没有就是 v2。 */
const CD2=32, CD3=40, CD=CD3;
const CDV=ver=>ver>=3?CD3:CD2;
const mkCScale=ver=>{ const c=new Array(CDV(ver)).fill(1); c[31]=1/250; if(ver>=3) for(const i of [32,33,37,38]) c[i]=1/40; return c; };
const CSCALE=mkCScale(3), CSCALE2=mkCScale(2);
const qm=x=>Math.min(250,Math.round(4*x));
const q=x=>{ x=Math.round(x*250); return x<0?0:x>250?250:x; };

/* 一个合法选项 → (花色下标 0..4, 强度, re) */
const suitIdx=s=>s===null||s===undefined?4:SUITC.indexOf(s);

/* rec:{vis:[牌种],seat,trumpRank,dealt,now,dealerKnown,dealer,first,levels,rebel,cur:{seat,suit,strength}|null,legal:[{suit,strength,re?}],gates?}
 * 写 S(SD)和 C(nc*CD),返回候选数 nc(含「不动」,下标 0)。ver=3 时 rec.hints 必须有(见 bid-hints.js),CD=40:
 *   32/33 = 引擎边际 m 的正 / 负部分(min(250,round(4|m|)),缩放 1/40;「不动」候选上放引擎最高分选项的边际)、34 = 是引擎最高分选项、35 = 引擎会动它(最高分且过门槛)、
 *   36 = 引擎选这个加固、37/38 = 加固项上 asPair−asSingle 的正 / 负部分(同 32/33 口径)、39 = 引擎什么都不做(只在「不动」候选上)。 全是花色无关的维度。 */
const CNT=new Uint8Array(54);
function suitBlock(rec,tr,s,out,o){
  for(let r=2;r<=14;r++) out[o+r-2]=CNT[s*13+r-2];
  const nl=CNT[s*13+tr-2]; out[o+13+Math.min(nl,2)]=1;
  let len=0; for(let r=2;r<=14;r++) if(r!==tr) len+=CNT[s*13+r-2];
  out[o+16]=len;
}
function feat(rec,S,C,ver){
  ver=ver||2; const CD=CDV(ver), hn=ver>=3?rec.hints:null;
  if(ver>=3&&!hn) throw new Error('v3 特征需要 rec.hints');
  S.fill(0,0,SD);
  CNT.fill(0); for(const t of rec.vis) CNT[t]++;
  const tr=rec.trumpRank, seat=rec.seat;
  let nl=0;
  for(let s=0;s<4;s++){ suitBlock(rec,tr,s,S,s*PS); nl+=CNT[s*13+tr-2]; }
  S[OFF.bj+Math.min(CNT[53],2)]=1; S[OFF.sj+Math.min(CNT[52],2)]=1; S[OFF.nLevel]=nl;
  S[OFF.dealt]=q(rec.dealt/100); S[OFF.nvis]=q(rec.vis.length/25); S[OFF.now]=rec.now?1:0;
  S[OFF.rank+tr-2]=1;
  const lv=rec.levels, my=lv[seat&1], op=lv[1-(seat&1)], gates=rec.gates||GATES;
  S[OFF.myLv+my-2]=1; S[OFF.oppLv+op-2]=1; S[OFF.myGate]=gates.includes(my)?1:0; S[OFF.oppGate]=gates.includes(op)?1:0;
  S[OFF.dealerKnown]=rec.dealerKnown?1:0;
  if(rec.dealerKnown&&rec.dealer>=0) S[OFF.dealerRel+((rec.dealer-seat)&3)]=1;
  S[OFF.firstRel+((rec.first-seat)&3)]=1;
  const cur=rec.cur;
  if(!cur) S[OFF.curKind]=1;
  else{ S[OFF.curKind+(cur.seat===seat?1:cur.seat%2===seat%2?2:3)]=1; S[OFF.curStr+cur.strength-1]=1; S[OFF.curSuit+suitIdx(cur.suit)]=1; }
  S[OFF.rebel]=rec.rebel?1:0;
  // 候选:0 = 不动
  let nc=1; C.fill(0,0,CD); C[0]=1;
  if(hn){
    const mt=hn.top>=0?hn.m[hn.top]:0; C[32]=qm(Math.max(0,mt)); C[33]=qm(Math.max(0,-mt));
    C[39]=(hn.reIdx<0&&!(hn.top>=0&&hn.pass))?1:0;
  }
  for(const o of rec.legal){
    const b=nc*CD, si=suitIdx(o.suit); C.fill(0,b,b+CD);
    C[b+1+si]=1; C[b+6+o.strength-1]=1;
    const re=o.re?1:0; C[b+10]=re;
    C[b+11]=(cur&&!re&&cur.seat!==seat)?1:0;
    C[b+12]=(cur&&si===suitIdx(cur.suit))?1:0;
    const n=si<4?CNT[si*13+tr-2]:0;
    C[b+13]=(o.strength===1&&n>=2)?1:0;
    if(si<4) for(let j=0;j<PS;j++) C[b+14+j]=S[si*PS+j];
    C[b+31]=q(Math.max(0,o.strength-(cur?cur.strength:0))/4);
    if(hn){
      const li=nc-1;
      if(re){ C[b+36]=hn.reIdx===li?1:0; C[b+37]=qm(Math.max(0,hn.rm)); C[b+38]=qm(Math.max(0,-hn.rm)); }
      else{ const m=hn.m[li]; C[b+32]=qm(Math.max(0,m)); C[b+33]=qm(Math.max(0,-m)); C[b+34]=hn.top===li?1:0; C[b+35]=(hn.top===li&&hn.pass)?1:0; }
    }
    nc++;
  }
  return nc;
}
/* 增广用下标:SPERM[π] 把局面行换位(新[j]=旧[SIDX[π][j]]),CPERM[π] 同理。π = 花色置换(旧花色 s → 新花色 π[s]) */
function layout(ver){
  const CD=CDV(ver||3);
  const perms=[]; (function gen(a,rest){ if(!rest.length){ perms.push(a.slice()); return; } for(let i=0;i<rest.length;i++) gen(a.concat(rest[i]),rest.filter((_,k)=>k!==i)); })([],[0,1,2,3]);
  const sidx=perms.map(p=>{ const idx=[...Array(SD).keys()];
    for(let s=0;s<4;s++){ for(let j=0;j<PS;j++) idx[p[s]*PS+j]=s*PS+j; idx[OFF.curSuit+p[s]]=OFF.curSuit+s; } return idx; });
  const cidx=perms.map(p=>{ const idx=[...Array(CD).keys()]; for(let s=0;s<4;s++) idx[1+p[s]]=1+s; return idx; });
  return {SD,CD,perms,sidx,cidx};
}
module.exports={SD,CD,CD2,CD3,CDV,PS,OFF,SSCALE:Float32Array.from(SSCALE),CSCALE:Float32Array.from(CSCALE),CSCALE2:Float32Array.from(CSCALE2),mkCScale,feat,layout,GATES,suitIdx,SUITC};
