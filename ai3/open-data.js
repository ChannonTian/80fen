/* ai3/open-data.js —— 开局模仿数据:跑真实开局(ai3/opening.js,界面语义,四座都是引擎),记下
 *   · 扣底样本(一局一条:33 张 / 主 / 级数 / 引擎埋的 8 张)→ bury-<k>.bin(定长 56 字节/条)
 *   · 亮主决策样本(每次 aiDeclDecide 被问到、且此刻有合法选项的:局面 + 合法选项 + 引擎的「裸判断」)→ bid-<k>.bin(定长 128 字节/条:80 字节局面 + 标签,后 48 字节是引擎提示 hints,见 bid-hints.js)
 * 用法:
 *   node ai3/open-data.js gen <种子起点> <分片数> <每片局数> <输出目录> [进程数=8]   并行跑,断点续跑(已有 .done 的分片跳过)
 *   node ai3/open-data.js shard <种子起点> <每片局数> <输出目录> <k>                     单个分片(gen 的子进程)
 *   node ai3/open-data.js stat <输出目录>                                               汇总
 * 种子 = 种子起点 + 分片号×每片局数 + 片内序号(+1);训练 / 验证 / 测试按种子分(见 SPLIT)。训练数据种子 ≥ 3e8,与验收的 h2h(14e5 起)不重叠。
 * 整场状态 M = sampleMatch(E.rng(seed*31+7))(同 ai-h2h 的 OPEN=real);低分造反规则按种子定:85% 'off'(界面出厂)/ 15% 'redeal'。
 * 「裸判断」= opening.js enginePre(不含骰子);骰子由环境加(applyDice),所以每个决策点的标签是确定的函数。
 * 亮主样本里「此刻没有合法选项」的决策(引擎必为 null)不存,只计数(stat 里报)—— 网络遇到它直接不动。
 * 标签 = 合法选项里的第几个(255 = 不动)。选项非空且标签 = 不动的样本按 PNULL 抽样保留,留下的记权重 1/PNULL(float32),指标按权重还原。 */
'use strict';
const fs=require('fs'), path=require('path'), vm=require('vm');
const OP=require('./opening.js'), BH=require('./bid-hints.js');
const SUITC='SHDC';
const BURY_REC=56, BID_REC=128, PNULL=0.2, P_REDEAL=0.15;

function loadE(){
  const f=path.join(__dirname,'..','80fen-test.html');
  const b=[...fs.readFileSync(f,'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
  const ctx={module:{exports:{}},console,Math,Object,Array,Set,Map,JSON,String,Number};
  ctx.globalThis=ctx; vm.createContext(ctx); vm.runInContext(b[0],ctx); return ctx.module.exports;
}
const suitIdx=s=>s===null||s===undefined?4:SUITC.indexOf(s);
const optByte=o=>(suitIdx(o.suit)<<4)|((o.strength&7)<<1)|(o.re?1:0);
/* 种子 → 划分:0 训练(90%)/ 1 验证(5%)/ 2 测试(5%) */
function split(seed){ const h=(Math.imul(seed>>>0,2654435761)>>>8)%20; return h===0?1:h===1?2:0; }
/* 一条 bid 记录的读法(训练导出 / 评估用) */
function readBid(buf,o){
  const r={seat:buf[o],dealt:buf[o+1],nvis:buf[o+2],now:buf[o+3],trumpRank:buf[o+4],dealerKnown:buf[o+5],dealer:buf[o+6]===255?-1:buf[o+6],first:buf[o+7],
    levels:[buf[o+8],buf[o+9]],rebel:buf[o+10],cur:buf[o+11]===255?null:{seat:buf[o+11],suit:buf[o+12]===4?null:SUITC[buf[o+12]],strength:buf[o+13]},
    nlegal:buf[o+14],label:buf[o+15]===255?-1:buf[o+15],flags:buf[o+16],margin:buf[o+17]/4,weight:buf.readFloatLE(o+20),
    seed:buf.readUInt32LE(o+60),vis:[],legal:[]};
  const hi=buf[o+80], ri=buf[o+81], m=[];
  for(let i=0;i<r.nlegal;i++) m.push(buf.readInt16LE(o+88+2*i)/BH.Q);
  r.hints={m,top:hi===255?-1:hi,reIdx:ri===255?-1:ri,pass:!!(buf[o+82]&1),hasRe:!!(buf[o+82]&2),rm:buf.readInt16LE(o+84)/BH.Q};
  for(let i=0;i<r.nvis;i++) r.vis.push(buf[o+24+i]);
  for(let i=0;i<r.nlegal;i++){ const b=buf[o+49+i]; r.legal.push({suit:(b>>4)===4?null:SUITC[b>>4],strength:(b>>1)&7,re:b&1}); }
  return r;
}
function readBury(buf,o){
  const types=[]; for(let i=0;i<33;i++) types.push(buf[o+i]);
  const chosen=[]; for(let i=0;i<8;i++) chosen.push(buf[o+38+i]);
  return {types,ts:buf[o+33],rank:buf[o+34],levels:[buf[o+35],buf[o+36]],declSeat:buf[o+37],chosen,seed:buf.readUInt32LE(o+48),dealerKnown:buf[o+52],redeals:buf[o+53]};
}

function shard(seed0,per,dir,k){
  const E=loadE(), eng=OP.engineDecider(E,'ui');
  const base=seed0+k*per;
  const keep=E.rng(base*3+11), bury=[], bid=[]; let nEmpty=0, nNull=0, nNullKept=0, nDecl=0, nOpen=0, nRe=0;
  let curSeed=0, curAtt=0;
  /* 记录用的决策器:行为 = 引擎(pre + 骰子,与 engineDecider 逐字相同),旁路把样本写下来 */
  const dec={trusted:true,name:'engine-record',
    decl(D){
      const pre=OP.enginePre(E,D), ret=OP.applyDice(D,pre,false);
      const legal=D.legal();
      if(!legal.length){ nEmpty++; return ret; }
      let label=255, margin=0, flags=0;
      if(pre.re){ const i=legal.findIndex(o=>o.re&&o.suit===pre.re.suit&&o.strength===2); label=i<0?255:i; flags|=2; }
      else if(pre.d&&pre.d.pass){
        const i=legal.findIndex(o=>!o.re&&o.suit===pre.d.opt.suit&&o.strength===pre.d.opt.strength);
        label=i<0?255:i; margin=Math.min(63.75,Math.max(0,pre.d.margin)); flags|=1;
      }
      let w=1;
      if(label===255){ nNull++; if(keep()>=PNULL) return ret; w=1/PNULL; nNullKept++; } else nDecl++;
      const b=Buffer.alloc(BID_REC);
      b[0]=D.seat; b[1]=D.dealt; b[2]=D.vis.length; b[3]=D.now?1:0; b[4]=D.trumpRank; b[5]=D.dealerKnown?1:0; b[6]=D.dealer<0?255:D.dealer; b[7]=D.firstTaker;
      b[8]=D.levels[0]; b[9]=D.levels[1]; b[10]=D.rebelHappened?1:0;
      if(D.curDecl){ b[11]=D.curDecl.seat; b[12]=suitIdx(D.curDecl.suit); b[13]=D.curDecl.strength; } else { b[11]=255; b[12]=255; b[13]=0; }
      b[14]=legal.length; b[15]=label; b[16]=flags; b[17]=Math.round(margin*4); b.writeFloatLE(w,20);
      D.vis.forEach((c,i)=>{ b[24+i]=c.id%54; });
      legal.forEach((o,i)=>{ b[49+i]=optByte(o); });
      b.writeUInt32LE(curSeed>>>0,60); b[64]=curAtt;
      const h=BH.engineHints(E,D,legal).h;
      b[80]=h.top<0?255:h.top; b[81]=h.reIdx<0?255:h.reIdx; b[82]=(h.pass?1:0)|(h.hasRe?2:0); b.writeInt16LE(Math.round(h.rm*BH.Q),84);
      h.m.forEach((x,i)=>b.writeInt16LE(Math.round(x*BH.Q),88+2*i));
      bid.push(b);
      return ret;
    },
    lowRebel:eng.lowRebel,
    discard(hand,trump,ctx){
      const ch=eng.discard(hand,trump,ctx);
      const b=Buffer.alloc(BURY_REC);
      hand.forEach((c,i)=>{ b[i]=c.id%54; });
      b[33]=trump.suit?SUITC.indexOf(trump.suit):4; b[34]=trump.rank; b[35]=ctx.levels[0]; b[36]=ctx.levels[1]; b[37]=ctx.seat;
      ch.forEach((c,i)=>{ b[38+i]=c.id%54; });
      b.writeUInt32LE(curSeed>>>0,48); b[52]=0; b[53]=0;
      bury.push(b);
      return ch;
    }};
  const t0=Date.now();
  for(let i=1;i<=per;i++){
    const seed=base+i; curSeed=seed;
    const M=OP.sampleMatch(E.rng(seed*31+7));
    const rb=E.rng(seed*77+3)()<P_REDEAL?'redeal':'off';
    const op=OP.run(E,seed,M,{deciders:()=>dec,fullRebel:rb});
    const b=bury[bury.length-1]; b[52]=op.dealerKnown?1:0; b[53]=op.redeals;
    nOpen++; if(op.declLog.some(d=>d.re)) nRe++;
  }
  const out=path.join(dir,'');
  fs.writeFileSync(path.join(dir,`bury-${k}.bin.tmp`),Buffer.concat(bury));
  fs.writeFileSync(path.join(dir,`bid-${k}.bin.tmp`),Buffer.concat(bid));
  fs.renameSync(path.join(dir,`bury-${k}.bin.tmp`),path.join(dir,`bury-${k}.bin`));
  fs.renameSync(path.join(dir,`bid-${k}.bin.tmp`),path.join(dir,`bid-${k}.bin`));
  fs.writeFileSync(path.join(dir,`${k}.done`),JSON.stringify({openings:nOpen,bury:bury.length,bid:bid.length,empty:nEmpty,declare:nDecl,nullAll:nNull,nullKept:nNullKept,reinforceOpenings:nRe,sec:(Date.now()-t0)/1000}));
}

function stat(dir){
  const T={openings:0,bury:0,bid:0,empty:0,declare:0,nullAll:0,nullKept:0,sec:0,shards:0};
  for(const f of fs.readdirSync(dir)) if(f.endsWith('.done')){ const j=JSON.parse(fs.readFileSync(path.join(dir,f),'utf8')); T.shards++; for(const k in T) if(k in j) T[k]+=j[k]; }
  return T;
}

module.exports={BURY_REC,BID_REC,PNULL,split,readBid,readBury,loadE,stat};
if(require.main===module){
  const a=process.argv.slice(2);
  if(a[0]==='shard') shard(+a[1],+a[2],a[3],+a[4]);
  else if(a[0]==='stat'){ const T=stat(a[1]); console.log(JSON.stringify(T),`\n每秒 ${(T.openings/T.sec).toFixed(0)} 局/核;非空决策 ${T.declare+T.nullAll}(要亮 ${T.declare} = ${(100*T.declare/(T.declare+T.nullAll)).toFixed(2)}%);空选项决策 ${T.empty}`); }
  else if(a[0]==='gen'){
    const [seed0,ns,per,dir]=[+a[1],+a[2],+a[3],a[4]], W=+(a[5]||8);
    fs.mkdirSync(dir,{recursive:true});
    const cp=require('child_process'); let next=0, running=0, fail=0;
    const launch=()=>{
      while(running<W&&next<ns){
        const k=next++; if(fs.existsSync(path.join(dir,`${k}.done`))) continue;
        running++;
        const p=cp.spawn(process.execPath,[__filename,'shard',String(seed0),String(per),dir,String(k)],{stdio:'inherit'});
        p.on('exit',c=>{ running--; if(c) fail++; if(next>=ns&&!running) console.log('done',JSON.stringify(stat(dir)),fail?`失败 ${fail} 片`:''); else launch(); });
      }
      if(next>=ns&&!running) console.log('done',JSON.stringify(stat(dir)));
    };
    launch();
  }
}
