/* 验收:ai3/opening.js 的界面语义开局对真人牌谱(80fen-record-2)的复现度。
 *   node test/opening-vs-records.js [records.jsonl=ai3/out/records.jsonl] [--v=0.7.67](只看该版本及之后)
 * 每局牌谱:种子码 → 整场状态 M;真人(座位 0)的亮主决定(decl 里没标 a:1 的)按发到第几张 at 注进去;AI 座位用引擎界面决策器。
 * 排队延迟界面用 Math.random(不可复现):回放时,AI 每次排队若在牌谱里找得到「到点应该亮」的那条(at 落在排队时刻之后一段窗口内),
 * 就把到点时刻钉在它的 at 上(窗口 排队时刻+12~45 张,真实延迟因设备而异);找不到的用模型延迟。所以这里量的是「决策逻辑 + 骰子」是否复现,不是延迟本身。
 * 报告:完全复现(亮主序列含 at / 主 / 庄家 / 底牌 / 扣底 / 初始手牌)、分类的不一致,以及「牌谱里每一条亮主在我这套规则下合法、
 * 最终主和庄家能由牌谱 decl 推出」。 */
'use strict';
const fs=require('fs'), path=require('path'), vm=require('vm');
process.chdir(path.join(__dirname,'..'));
const O=require('../ai3/opening.js'), {isTestGame}=require('./records-filter.js');
const file=process.argv.slice(2).find(a=>!a.startsWith('--'))||'ai3/out/records.jsonl';
const vmin=(process.argv.find(a=>a.startsWith('--v='))||'').slice(4)||'0.0.0';
const verNum=v=>{ const m=(v||'').match(/v(\d+)\.(\d+)\.(\d+)/); return m?(+m[1])*1e6+(+m[2])*1e3+(+m[3]):0; };
const vmn=verNum('v'+vmin);
const blocks=[...fs.readFileSync('80fen-test.html','utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
const ctx={module:{exports:{}},console,Math,Object,Array,Set,Map,JSON,String,Number}; ctx.globalThis=ctx; vm.createContext(ctx); vm.runInContext(blocks[0],ctx);
const E=ctx.module.exports;
const dec=O.engineDecider(E,'ui');

function parseSeedCode(txt){          // 照 80fen-test.html 的 parseSeedCode
  const t=String(txt||'').trim().toUpperCase().replace(/\s+/g,'');
  const m=t.match(/^(\d+)((?:-[A-Z][-\d.]*?)*)$/); if(!m||!m[2]) return null;
  const st={seed:+m[1]}; let scr=false;
  for(const p of m[2].split(/-(?=[A-Z])/).filter(Boolean)){
    const k=p[0], v=p.slice(1);
    if(k==='D') st.dealer=+v; else if(k==='L') st.levels=v.split('.').map(Number);
    else if(k==='R') st.round=+v; else if(k==='P') st.played=v.split('.').map(Number);
    else if(k==='X') scr=true; else if(k==='T') st.rot=+v; else return null;
  }
  if(!st.levels) return null;
  st.dealer=st.dealer==null?-1:st.dealer; st.scramble=scr&&st.dealer>=0;
  st.round=st.round||0; st.played=st.played||[-1,-1]; st.rot=st.rot||0; return st;
}
const nm=c=>c.suit==='X'?'X'+c.rank:c.suit+c.rank;
const srt=a=>a.slice().sort().join();
const decKey=d=>`${d.seat}${d.suit}${d.strength}${d.re?'r':''}`;

const recs=fs.readFileSync(file,'utf8').split('\n').filter(Boolean).map(l=>{try{return JSON.parse(l)}catch(e){return null}}).filter(Boolean);
const T={n:0,exact:0,searched:0,exactNoAt:0,final:0,trumpOnly:0,skip:{}}, cat={}, byVer={}, legal={ok:0,bad:0,decls:0,trumpFromLog:0,trumpBad:0};
const examples={};
const bump=(k,r)=>{ cat[k]=(cat[k]||0)+1; (examples[k]=examples[k]||[]).length<3&&examples[k].push(r.id.slice(0,8)); };
for(const r of recs){
  if(isTestGame(r)){ T.skip.test=(T.skip.test||0)+1; continue; }
  if(verNum(r.version)<vmn){ T.skip.oldver=(T.skip.oldver||0)+1; continue; }
  const st=parseSeedCode(r.seed); if(!st){ T.skip.noseed=(T.skip.noseed||0)+1; continue; }
  if(!r.trump||r.declSeat==null||r.declSeat<0){ T.skip.notrump=(T.skip.notrump||0)+1; continue; }
  if((r.engines||[]).some(e=>e!=='latest'&&e!=='')){ T.skip.engine=(T.skip.engine||0)+1; continue; }
  const M={levels:st.levels,dealer:st.dealer,round:st.round,played:st.played,rot:st.rot,scramble:st.scramble};
  const H=r.human??0, decls=(r.decl||[]);
  const auto=decls.some(d=>d.a);                       // 托管替人亮过 → 座位 0 按 AI(不排队)
  const hd=decls.filter(d=>d.seat===H&&!d.a);
  const fr=(r.rules&&r.rules.fullRebel)||'off', gates=(r.rules&&r.rules.gates)||[2,5,10,13];
  const ver=(r.version.match(/v\d+\.\d+\.\d+/)||['?'])[0];
  const bv=byVer[ver]||(byVer[ver]={n:0,exact:0,final:0}); bv.n++; T.n++;
  // ---- 合法性:牌谱每条亮主在规则下合法、最终主 / 庄家由 decl 推出 ----
  {
    const human={seat:-1,decl:decls.filter(d=>true).map(d=>({seat:d.seat,at:d.at,suit:d.suit,strength:d.strength}))};
    const o=O.run(E,st.seed,M,{deciders:()=>({decl:()=>null,lowRebel:()=>false,discard:(h,t)=>E.aiDiscard(h,t),trusted:true}),fullRebel:'off',gates,human});
    legal.decls+=decls.length; legal.bad+=human.illegal|0; legal.ok+=decls.length-(human.illegal|0);
    const last=decls[decls.length-1];
    const tsuit=last?last.suit:null;
    if(o.trump.suit===r.trump.suit&&o.trump.rank===r.trump.rank&&o.declSeat===r.declSeat) legal.trumpFromLog++; else legal.trumpBad++;
  }
  // ---- 完整回放 ----
  /* choices:对「牌谱里找不到配对」的排队,逐个指定到点时刻:0 = 模型延迟,1 = 早(排队后 16 张),2 = 晚(排队后 40 张),3 = 拖到发完牌之后。
   * 默认全 0。牌谱里没记没亮成的那些排队到底几时到点是看不见的(真人局里是 Math.random),所以失败的局会再搜一遍这些选择。 */
  const play=(choices)=>{
    const q={}; for(const d of decls) if(d.seat!==H||auto) (q[d.seat]=q[d.seat]||[]).push({at:d.at,used:false});
    let nu=0;
    const fireAt=(seat,t0,due)=>{
      const L=q[seat]||[];
      if(process.env.CALIB){           // 标定:宽窗口配对,记 at − 排队时刻
        for(const e of L){ if(e.used||e.at===100||e.at<=t0+8||e.at>t0+70) continue; e.used=true; (global.DIFFS=global.DIFFS||[]).push(e.at-t0); return e.at+0.5; }
        return due;
      }
      for(const e of L){ if(e.used) continue;
        const lo=t0+12, hi=t0+45;          // 宽窗口:真实一张牌的时间因设备而异(标定见 CALIB=1:16~36 张)
        if(e.at===100?(t0>=55):(e.at>=lo&&e.at<=hi)){ e.used=true; return e.at===100?Math.max(due,100):e.at+0.5; } }
      const c=(choices?choices[nu]:0)|0; nu++;
      return c===0?due:c===1?t0+16:c===2?t0+40:100+t0/1000;
    };
    const o=O.run(E,st.seed,M,{deciders:()=>dec,fullRebel:fr,gates,redeals0:r.redeals|0,instant:auto?[H]:[],
      human:auto?null:{seat:H,decl:hd,lowRebel:false,buried:r.buried},fireAt,log:true});
    return {o,nu};
  };
  const recKey=decls.map(d=>decKey({seat:d.seat,suit:d.suit,strength:d.strength,re:d.re})).join('|'), recAtS=decls.map(d=>d.at).join();
  const sameDecl=o=>o.declLog.map(decKey).join('|')===recKey&&o.declLog.map(d=>d.at).join()===recAtS;
  let o, searched=false;
  try{
    const r0=play(null); o=r0.o;
    if(!sameDecl(o)&&r0.nu>0&&r0.nu<=8){          // 搜一遍看不见的到点时刻
      const k=r0.nu, tot=Math.pow(4,k);
      for(let m=1;m<tot;m++){ const ch=[]; let x=m; for(let i=0;i<k;i++){ ch.push(x&3); x>>=2; }
        const rr=play(ch); if(sameDecl(rr.o)){ o=rr.o; searched=true; break; } }
    }
  }catch(e){ bump('崩溃:'+e.message.slice(0,40),r); continue; }
  const mine=o.declLog.map(decKey).join('|'), rec=recKey;
  const mineAt=o.declLog.map(d=>d.at).join(), recAt=decls.map(d=>d.at).join();
  const trumpOK=o.trump.suit===r.trump.suit&&o.trump.rank===r.trump.rank&&o.declSeat===r.declSeat;
  const kOK=!r.kitty||srt(o.kitty.map(nm))===srt(r.kitty);
  const ihOK=!r.initialHands||o.hands.every((h,s)=>srt(h.map(nm))===srt(r.initialHands[s]));
  const buryChk=(r.buried&&!(r.declSeat===H&&!auto))?srt(o.buried.map(nm))===srt(r.buried):null;
  const redealOK=o.redeals===(r.redeals|0);
  const seqOK=mine===rec, atOK=mineAt===recAt;
  if(trumpOK){ T.final++; bv.final++; }
  if(!kOK) bump('底牌不同(发牌 / 先拿牌者)',r);
  else if(!redealOK) bump('我重发了(牌谱没有):造反骰子 / 规则差',r);
  else if(!seqOK&&trumpOK) bump('亮主序列不同但最终主 / 庄家相同',r);
  else if(!seqOK) bump('亮主序列不同且最终主 / 庄家不同'+(auto?'(托管)':''),r);
  else if(!atOK) bump('序列相同、张数 at 不同(时间)',r);
  else if(buryChk===false) bump('亮主全一致、AI 扣底不同',r);
  else if(!ihOK&&!r.partial) bump('亮主 / 扣底一致、初始手牌不同(?)',r);
  else{ T.exact++; bv.exact++; if(searched) T.searched++; bump(searched?'完全复现(靠搜到点时刻)':'完全复现',r); }
  if(seqOK) T.exactNoAt++;
  if(process.env.DBG&&!(seqOK&&atOK)) console.log(r.id.slice(0,8),r.seed,'H'+H,auto?'AUTO':'','rec:',decls.map(d=>decKey(d)+'@'+d.at).join(' '),'| mine:',o.declLog.map(d=>decKey(d)+'@'+d.at).join(' '),'| trump',JSON.stringify(r.trump),r.declSeat,'vs',JSON.stringify(o.trump),o.declSeat);
}
console.log(`牌谱 ${recs.length} 局;参与 ${T.n} 局(自 v${vmin} 起);剔除 ${JSON.stringify(T.skip)}`);
console.log(`  最终主 + 庄家复现 ${T.final}/${T.n}(${(100*T.final/T.n).toFixed(1)}%);亮主序列(座位 / 花色 / 强度 / 加固)复现 ${T.exactNoAt}/${T.n};含 at 与扣底 / 手牌全部复现 ${T.exact}/${T.n}(其中 ${T.searched} 局要靠搜「牌谱里看不见的那些排队几时到点」)`);
console.log('  分类:'); for(const k of Object.keys(cat).sort((a,b)=>cat[b]-cat[a])) console.log(`    ${String(cat[k]).padStart(4)}  ${k}   e.g. ${examples[k].join(' ')}`);
console.log(`  合法性(牌谱 decl 逐条注进去):${legal.ok}/${legal.decls} 条合法,非法 ${legal.bad};最终主 + 庄家能由 decl 推出 ${legal.trumpFromLog}/${T.n}(不能 ${legal.trumpBad})`);
console.log('  按版本:'+Object.keys(byVer).sort().map(v=>`${v} ${byVer[v].final}/${byVer[v].n}(全复现 ${byVer[v].exact})`).join('  '));

if(global.DIFFS){ const d=global.DIFFS.sort((a,b)=>a-b); console.log('CALIB n',d.length,'min',d[0],'p5',d[Math.floor(d.length*.05)],'median',d[d.length>>1],'p95',d[Math.floor(d.length*.95)],'max',d[d.length-1]); console.log(d.join(' ')); }
