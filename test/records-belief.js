/* 读牌网络读真人准不准 —— 真人牌谱上的猜牌准头(读牌网络是从网络自己的打法学的,换成真人打法打多少折扣)。
 *
 *   node test/records-belief.js <牌谱.jsonl> [--V=npkw,bn] [--N=8] [--Nmin=2] [--W=16] [--minh=0.8] [--bel=ai3/out/bel/bel-v1.json] [--shard=i/n] [--out=x.jsonl]
 *   node test/records-belief.js --sum <x.jsonl>...          汇总(按局自助法给标准误)
 *
 * 照记录原样重放每一局(不换任何一手),在三家 AI(座位 1 / 2 / 3)每次轮到出牌、自己手里 Nmin ~ N 张时,用只看公开信息的办法抽 W 个世界,
 *   和真实四家牌比:放对位置的牌占比,分「真人那家」「别的 AI 两家」「底」三份记(同一决策点上比,口径同 ai3/rl/eval-guess.js 的 acc)。
 *   只有 1 张牌型可出的点也算(这里量的是读牌,不是选牌)。
 * 取局:打完、非重打、非自动测试局(records-filter)、人那一座自己出的手(by = h)占 ≥ minh —— 托管局里「真人」其实是 AI。
 * 每局一行:{id,pid,ver,h(真人自己出的占比),n(决策点),v:{办法:{hu:[对,总],ai:[对,总],kt:[对,总]}}}。牌谱含玩家数据,输出只放 ai3/out(不进 git)。 */
'use strict';
const fs=require('fs'), path=require('path');
const ROOT=path.join(__dirname,'..'), argv=process.argv.slice(2);
const opt=(k,d)=>{ const a=argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const files=argv.filter(a=>!a.startsWith('--'));

function sum(){
  const rows=[]; for(const f of files) for(const l of fs.readFileSync(f,'utf8').split('\n')) if(l.trim()) rows.push(JSON.parse(l));
  const V=Object.keys(rows[0].v), P=['hu','ai','kt'], NM={hu:'真人那家',ai:'两家 AI',kt:'底牌',all:'合计'};
  const rate=(rs,v,p)=>{ let a=0,b=0; for(const r of rs) for(const q of p==='all'?P:[p]){ a+=r.v[v][q][0]; b+=r.v[v][q][1]; } return 100*a/b; };
  // 以局为单位的自助法;seed 固定
  let s=12345; const rnd=()=>{ s=(s*1103515245+12345)&0x7fffffff; return s/0x7fffffff; };
  const boots=[]; for(let k=0;k<400;k++) boots.push(rows.map(()=>rows[(rnd()*rows.length)|0]));
  const se=f=>{ const x=boots.map(f), m=x.reduce((a,b)=>a+b,0)/x.length; return Math.sqrt(x.reduce((a,b)=>a+(b-m)*(b-m),0)/(x.length-1)); };
  console.log(`${rows.length} 局,${new Set(rows.map(r=>r.pid)).size} 位玩家,${rows.reduce((a,r)=>a+r.n,0)} 个决策点`);
  for(const p of [...P,'all']){
    const base=V[0];
    console.log(`  ${NM[p]}:`+V.map(v=>` ${v} ${rate(rows,v,p).toFixed(1)}%`).join('')+V.slice(1).map(v=>`   ${v} − ${base} ${(rate(rows,v,p)-rate(rows,base,p)).toFixed(1)} ±${se(rs=>rate(rs,v,p)-rate(rs,base,p)).toFixed(1)}`).join(''));
  }
  const by={}; for(const r of rows) (by[r.pid]=by[r.pid]||[]).push(r);
  console.log('  按玩家(真人那家,≥ 15 局):');
  let i=0; for(const rs of Object.values(by).sort((a,b)=>b.length-a.length)) if(rs.length>=15) console.log(`    玩家 ${++i}(${rs.length} 局):`+V.map(v=>` ${v} ${rate(rs,v,'hu').toFixed(1)}%`).join(''));
}
if(argv.includes('--sum')){ sum(); process.exit(0); }

const {isTestGame}=require('./records-filter.js');
const K=require('../ai3/kernel.js'), ES=require('../ai3/eg-search.js'), {typeOf,tsOf}=require('../ai3/view-state.js');
const KODDS=JSON.parse(fs.readFileSync(path.join(ROOT,'ai3/kitty-odds.json'),'utf8')).odds;
const BEL=require('../ai3/bel-net.js').load(path.resolve(ROOT,opt('bel','ai3/out/bel/bel-v1.json')));
const NMAX=+opt('N','8'), NMIN=+opt('Nmin','2'), NW=+opt('W','16'), MINH=+opt('minh','0.8'), VN=opt('V','npkw,bn').split(','), OUT=opt('out','');
const [SI,SN]=opt('shard','0/1').split('/').map(Number);
const PS=require('../ai3/eg-pimc.js').create({L:ES.L,K,roll:null,buryNet:null,W:NW,z:1,kodds:KODDS,bel:BEL}), WS=PS.WS;
const VOPT={}; for(const v of VN) VOPT[v]=PS.parse(v);
const ty=x=>typeOf({suit:x[0],rank:+x.slice(1)});

const ST=K.newState(), BUF=new Uint8Array(64), skip={};
const bump=k=>{ skip[k]=(skip[k]||0)+1; };
function oneGame(r){
  const hum=r.human??0; let h=0, all=0;
  for(const t of r.tricks) for(const p of t.plays) if(p.seat===hum){ all++; if((p.by||'h')==='h') h++; }
  if(!all||h/all<MINH) return bump('真人自己出的不到 '+MINH);
  const D=r.declSeat, hands=r.initialHands.map(a=>a.map(ty)), bur=(r.buried||[]).map(ty);
  if(hands.some(a=>a.length!==25)||bur.length!==8) return bump('手牌 / 底张数不对');
  const tot=new Uint8Array(54); for(const a of [...hands,bur]) for(const t of a) tot[t]++;
  if(tot.some(x=>x!==2)) return bump('牌的总账不对');
  const row={id:r.id.slice(0,8),pid:String(r.pid||'?').slice(0,8),ver:(r.version||'').replace(/^.*?(v[\d.]+).*$/,'$1'),h:+(h/all).toFixed(2),n:0,v:{}};
  for(const v of VN) row.v[v]={hu:[0,0],ai:[0,0],kt:[0,0]};
  const pins=ES.pinsOf({declLog:r.decl||[],trump:r.trump,declSeat:D,levels:r.levelsBefore,dealerKnown:r.dealer>=0});
  K.reset(ST,hands,bur,tsOf(r.trump),r.trump.rank,D);
  let dec=0;
  for(const t of r.tricks) for(let i=0;i<4;i++){
    const p=t.plays[i], me=p.seat;
    if(ST.cur!==me) return bump('出牌顺序对不上');
    if(me!==hum&&ST.hn[me]<=NMAX&&ST.hn[me]>=NMIN){
      const rs=(ES.seedOf(ST,me)+dec++)&0x7fffffff;
      for(const v of VN){
        const o=row.v[v];
        PS.choose(ST,me,[null],pins,VOPT[v],rs,null,W=>{
          for(const s of WS.seats){ let a=0; for(let c=0;c<54;c++) a+=Math.min(W.hand[s*54+c],ST.hand[s*54+c]); const q=s===hum?o.hu:o.ai; q[0]+=a/NW; q[1]+=ST.hn[s]/NW; }
          if(WS.hasKit){ let a=0; for(let c=0;c<54;c++) a+=Math.min(W.kitty[c],ST.kitty[c]); o.kt[0]+=a/NW; o.kt[1]+=8/NW; }
        },true);
      }
      row.n++;
    }
    const c=p.cards.map(ty).sort((a,b)=>a-b); BUF[0]=c.length; for(let k=0;k<c.length;k++) BUF[1+k]=c[k];
    if(i===0) K.playLeadRaw(ST,BUF,0); else K.playFollow(ST,BUF,0);
  }
  if(!row.n) return bump('没有决策点');
  for(const v of VN) for(const q of Object.values(row.v[v])) q[0]=+q[0].toFixed(3);
  return row;
}
const seen=new Set(); let n=0, idx=0; const lines=[];
for(const f of files) for(const l of fs.readFileSync(f,'utf8').split('\n')){
  if(!l.trim()) continue;
  if((idx++)%SN!==SI) continue;
  const r=JSON.parse(l);
  if(seen.has(r.id)){ bump('重复'); continue; } seen.add(r.id);
  if(r.replay){ bump('重打'); continue; }
  if(!r.tricks||!r.initialHands||r.defendersWin===undefined||r.tricks.some(t=>(t.plays||[]).length!==4)){ bump('没打完 / 缺字段'); continue; }
  if(r.tricks.reduce((a,t)=>a+t.plays[0].cards.length,0)!==25){ bump('没打完 / 缺字段'); continue; }
  if(isTestGame(r)){ bump('自动测试局'); continue; }
  const row=oneGame(r); if(row){ n++; lines.push(JSON.stringify(row)); }
}
if(OUT) fs.writeFileSync(OUT,lines.join('\n')+(lines.length?'\n':'')); else console.log(lines.join('\n'));
console.error(`用了 ${n} 局;剔掉 ${JSON.stringify(skip)};「没对子」退回 ${WS.npFail}`);
