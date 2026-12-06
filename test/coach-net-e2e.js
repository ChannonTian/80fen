#!/usr/bin/env node
/* 教练跟网络(v0.8.4,COACH_NET)的浏览器端到端:测试版真页面,教练开、托管关,人这一座由脚本出牌。
 *
 *   node test/coach-net-e2e.js [--rounds=1] [--debug]
 *
 * 用例 1(网络那条路,桌面 1280x800,教练默认设置但不出题、严格模式开):打 N 整局。人这一座每到自己出牌:
 *   · 在页面里现算网络会出哪手(window.__ENGINES['nn-rl2'].coachEval(view, plays),view 与 viewFor 同形);
 *   · 点「问六六」(window.__askCoach):提示的牌(G.hintCards)必须 = 网络那手;建议单的首选标签按网络把握
 *     (p ≥ 0.8「最佳」,否则「我会出」;没得选的除外),教练消息里不许出现负的「约亏」;
 *   · 轮流出:偶数手出网络那手,奇数手故意出一手网络概率最低的合法牌(单张墩 / 领出挑单张;多张墩在提示和 genFollow 几手里挑);
 *   · 出完对账 window.__coachLast(界面 coachNetFeedback 记的最近一次判定)和消息流:
 *       出的是网络那手 → kind null、没有 ⚠️ / 🤔;
 *       'warn'  → 有一条 ⚠️(kind warn,「更好的是」),且 gap > 门槛、网络给你这手的概率 < 0.2(或不在候选里);
 *       'doubt' → 有一条 🤔(kind doubt,「存疑」);'net' → 有一条 🤔(kind doubt,「不计入失误」),且 pY < 0.05、pN ≥ 0.6;
 *       null    → 没有 ⚠️ / 🤔;
 *     严格模式的确认框只在 'warn' 且 gap > 门槛 × 1.6 时弹(弹了就点「确定」照出);
 *   · 局末:coachNotes 条数 = 'warn' + 'doubt' 的次数('net' 不进复盘),复盘里列的失误不多于 'warn' 次数;
 *   · 没有 pageerror / console 报错;报教练每次评估的耗时(window.__coachMs)。
 * 用例 2(原来那条路):掐掉 nn-rl2.f32 → 网络没就绪,eng(HUMAN) = 内置引擎。打一局里人这一座的前 10 手:
 *   提示 = 块① 引擎首选(页面里现算 aiChooseLead / aiChooseFollow);建议单不出现「我会出」;window.__coachLast 一直没有;
 *   故意出的低分牌照旧可以报 ⚠️;没有 pageerror。
 * 牌谱绝不能传到收集表,所以到 script.google.com 的请求一律掐掉(同 play-ui-e2e.js)。
 * 需要 Playwright(PLAYWRIGHT=… 指向包目录,CHROMIUM=… 指向浏览器可执行文件,同 play-ui-e2e.js)。页面计时器压缩 8 倍,AI 思考时间设 0。 */
'use strict';
const fs=require('fs'), path=require('path'), http=require('http');
const args=Object.fromEntries(process.argv.slice(2).map(a=>{const m=a.match(/^--([^=]+)(?:=(.*))?$/);return m?[m[1],m[2]??true]:[a,true];}));
let pw;
for(const p of [process.env.PLAYWRIGHT,'playwright','playwright-core','/opt/node22/lib/node_modules/playwright'].filter(Boolean)){
  try{ pw=require(p); break; }catch(_){}
}
if(!pw){ console.error('找不到 Playwright(设 PLAYWRIGHT=… 指向它)'); process.exit(2); }
const CHROMIUM=process.env.CHROMIUM||(fs.existsSync('/opt/pw-browsers/chromium')?'/opt/pw-browsers/chromium':undefined);
const ROOT=path.resolve(__dirname,'..');
const PAGE='80fen-test.html', ENG='nn-rl2', LSP='80fen-t-';
const ROUNDS=+args.rounds||1;

function serve(){
  return new Promise(res=>{
    const types={'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.woff2':'font/woff2','.png':'image/png','.svg':'image/svg+xml','.webp':'image/webp','.f32':'application/octet-stream','.mp3':'audio/mpeg','.m4a':'audio/mp4'};
    const srv=http.createServer((q,r)=>{
      const f=path.join(ROOT,decodeURIComponent(q.url.split('?')[0].split('#')[0]));
      if(!f.startsWith(ROOT)||!fs.existsSync(f)||fs.statSync(f).isDirectory()){r.writeHead(404);r.end();return;}
      r.writeHead(200,{'content-type':types[path.extname(f)]||'application/octet-stream'});fs.createReadStream(f).pipe(r);
    }).listen(0,'127.0.0.1',()=>res(srv));
  });
}
async function open(browser,base,blockWeights){
  const ctx=await browser.newContext({viewport:{width:1280,height:800}});
  await ctx.route('https://script.google.com/**',q=>q.abort());          // 牌谱上传:必须掐掉
  if(blockWeights) await ctx.route('**/engines/'+ENG+'.f32',q=>q.abort());
  const p=await ctx.newPage(), errors=[], consoleErrs=[], dialogs=[];
  p.on('pageerror',e=>errors.push(e.message));
  p.on('console',m=>{ if(args.debug) console.log('      page:',m.text());
    if(m.type()==='error'&&!/script\.google\.com/.test(m.location().url||'')&&!(blockWeights&&/nn-rl2\.f32/.test(m.location().url||''))) consoleErrs.push(m.text()); });
  p.on('response',r=>{ if(r.status()>=400) errors.push('请求失败 '+r.status()+' '+r.url().replace(base,'')); });
  p.on('dialog',d=>{ dialogs.push(d.message()); d.accept(); });   // 确认框开着时页面里跑不了 evaluate,先点掉,判定事后对
  await p.addInitScript(([lsp])=>{
    const st=window.setTimeout; window.setTimeout=(f,t,...a)=>st(f,(t||0)/8,...a);
    try{ localStorage.setItem(lsp+'set',JSON.stringify({engineVer:['','','',''],aiThinkMin:0,aiThinkMax:0,trickHold:0,declWait:0,autoLast:false}));
         localStorage.setItem(lsp+'coach',JSON.stringify({on:true,gapSens:'中',strict:true,review:true,quiz:false})); }catch(e){}
  },[LSP]);
  await p.goto(base+'/'+PAGE); await p.waitForTimeout(300);
  return {ctx,p,errors,consoleErrs,dialogs};
}
const gst=p=>p.evaluate(()=>{const G=window.__G&&window.__G(); const ov=document.getElementById('overlay');
  return G&&{ph:G.phase,ended:!!G.ended,tricks:G.tricks.length,auto:G.auto,
    my:!G.ended&&G.phase==='play'&&G.trick.length<4&&(G.leader+G.trick.length)%4===0,
    endScreen:!!G.ended&&ov&&ov.style.display!=='none'&&!!ov.querySelector('[onclick*="__next"]')};});
async function until(p,fn,ms,what){ const t0=Date.now(); for(;;){ const s=await gst(p); if(s&&fn(s)) return s;
  if(Date.now()-t0>ms) throw new Error('等不到:'+what+' '+JSON.stringify(s)); await p.waitForTimeout(30); } }
/* 开一局:发牌 / 亮主 / 扣底托管(AI 替你定),进出牌阶段就关掉托管 */
async function startRound(p,k){
  if(k===0) await p.evaluate(()=>window.__start()); else await p.evaluate(()=>window.__next());
  await p.waitForTimeout(80);
  await p.evaluate(()=>{ if(!window.__G().auto) window.__setAuto(true); });
  for(let guard=0;;guard++){
    const s=await gst(p); if(s.ph==='play'){ await p.evaluate(()=>window.__setAuto(false)); break; }
    if(s.ph==='finalDecl') await p.evaluate(()=>window.__skipDecl&&window.__skipDecl());
    if(guard>3000) throw new Error('等不到出牌阶段');
    await p.waitForTimeout(20);
  }
}
/* 在页面里:此刻人这一座的 view、网络那手(及概率)、引擎首选、给脚本挑的「低概率」那手 */
const probe=(p,useNet)=>p.evaluate(([eng,useNet])=>{
  const G=window.__G(), seat=0, plays=G.trick.slice(), t=G.trump;
  const view={seat,hand:G.hands[seat],trump:t,declSeat:G.declSeat,history:[...G.tricks.flatMap(x=>x.plays),...G.trick],
              buriedKnown:seat===G.declSeat?G.buried:[],decl:G.decl,declLog:G.declLog,humanSeat:seat};
  const key=cs=>cs.map(c=>c.suit+c.rank).sort().join();
  const ids=cs=>cs.map(c=>c.id);
  const out={no:G.tricks.length+1,lead:!plays.length};
  const E=plays.length?aiChooseFollow(view,plays):aiChooseLead(view);
  out.eng=ids(E.cards); out.engKey=key(E.cards);
  const nn=window.__ENGINES&&window.__ENGINES[eng];
  const N=useNet&&nn?nn.coachEval(view,plays):null;
  if(N){ out.net=ids(N.cards); out.netKey=key(N.cards); out.p=N.p; }
  // 候选:领出挑单张;单张墩挑合法单张;多张墩:网络那手 + genFollow 几手
  let cands=[];
  if(!plays.length) cands=view.hand.map(c=>[c]);
  else{ const lead=classify(plays[0].cards,t), n=lead.cards.length;
    if(n===1) cands=view.hand.filter(c=>isLegalFollow(view.hand,lead,[c],t)).map(c=>[c]);
    else{ cands=[E.cards]; for(let s=1;s<=6;s++) cands.push(genFollow(view.hand,lead,t,rng(s*7919+G.tricks.length))); } }
  if(N){ let best=null, bp=9; for(const cs of cands){ const q=N.probOf(cs); const v=q==null?1.5:q; if(v<bp){ bp=v; best=cs; } }   // 不在网络候选里的排最后
    out.low=ids(best); out.lowP=bp; }
  else{ const other=cands.find(cs=>key(cs)!==out.engKey)||cands[0]; out.low=ids(other); }
  return out;
},[ENG,useNet]);
const fails=[];
const ok=(c,msg)=>{ console.log((c?'  通过 ':'  失败 ')+msg); if(!c) fails.push(msg); };

async function humanTurn(p,useNet,idx,acc,dialogs){
  const pr=await probe(p,useNet);
  const chat0=await p.evaluate(()=>window.__chat().length);
  // 问六六:提示 = 网络那手(网络那条路)/ 引擎首选(原来那条路)
  await p.evaluate(()=>{ window.__G().hintCards=null; window.__askCoach(); });
  const ask=await p.evaluate(n0=>{ const G=window.__G(), hint=G.hintCards?[...G.hintCards]:[];
    const h=G.hands[0], cs=hint.map(id=>h.find(c=>c.id===id)).filter(Boolean);
    const adv=window.__chat().slice(n0).filter(m=>m.from==='coach'&&m.kind==='advice').pop();
    return {key:cs.map(c=>c.suit+c.rank).sort().join(),n:hint.length,html:adv?adv.html:''}; },chat0);
  const want=useNet?pr.netKey:pr.engKey;
  acc.asks++; if(ask.key!==want){ acc.hintBad++; if(acc.ex.length<4) acc.ex.push({no:pr.no,hint:ask.key,want}); }
  if(useNet&&!/没得选/.test(ask.html)){
    const tag=pr.p>=0.8?'最佳':'我会出';
    if(!new RegExp('tag top">'+tag+'<').test(ask.html)){ acc.tagBad++; if(acc.ex.length<6) acc.ex.push({no:pr.no,p:pr.p,tagWant:tag,html:ask.html.slice(0,200)}); }
    if(pr.p<0.5) acc.low++;
  }
  if(!useNet&&/我会出/.test(ask.html)) acc.netTagOld++;
  if(useNet&&acc.samples){ const S=acc.samples;   // 留几条消息原文给报告看
    if(!S.adv1&&/也可以/.test(ask.html)) S.adv1=ask.html;
    if(!S.adv2&&/两可/.test(ask.html)) S.adv2=ask.html; }
  // 出牌:偶数手出提示,奇数手出「低概率」那手
  const playLow=idx%2===1;
  const ids=playLow?pr.low:(useNet?pr.net:pr.eng), nd=dialogs.length;
  await p.evaluate(ids=>{ const G=window.__G(); G.selected.clear(); ids.forEach(i=>G.selected.add(i));
    const b=document.getElementById('btnPlay'); b.disabled=false; b.click(); },ids);
  await p.waitForTimeout(60);
  const res=await p.evaluate(([n0,no])=>{ const G=window.__G();
    const ms=window.__chat().slice(n0).filter(m=>m.from==='coach'&&m.no===no&&(m.kind==='warn'||m.kind==='doubt'));
    return {last:window.__coachLast||null,msgs:ms.map(m=>({kind:m.kind,html:m.html})),notes:G.coachNotes.length}; },[chat0,pr.no]);
  const dialog=dialogs.length>nd;
  const L=res.last&&res.last.no===pr.no?res.last:null;
  const same=ids.slice().sort().join()===(useNet?pr.net:pr.eng).slice().sort().join();
  if(!useNet){ if(res.last) acc.lastOld++; if(res.msgs.some(m=>m.kind==='warn')) acc.oldWarn++; return; }
  if(!L){ acc.noLast++; return; }
  const k=L.kind, w=res.msgs.find(m=>m.kind==='warn'), d=res.msgs.find(m=>m.kind==='doubt');
  acc.kinds[k||'null']=(acc.kinds[k||'null']||0)+1;
  let bad='';
  if(same&&(k||res.msgs.length)) bad='出的是网络那手却有判定 / 消息';
  else if(k==='warn'){ if(!w||!/更好的是/.test(w.html)) bad='warn 没有 ⚠️ 消息';
    else if(!(L.gap>L.thr&&(L.pY==null||L.pY<0.2))) bad='warn 不满足 gap>门槛 且 p<0.2'; }
  else if(k==='doubt'){ if(!d||!/存疑/.test(d.html)) bad='doubt 没有「存疑」消息'; }
  else if(k==='net'){ if(!d||!/不计入失误/.test(d.html)) bad='net 没有 🤔 消息';
    else if(!(L.pY!=null&&L.pY<0.05&&L.pN>=0.6)) bad='net 不满足 pY<0.05 且 pN≥0.6'; }
  else if(res.msgs.length) bad='判定 null 却有 ⚠️ / 🤔 消息';
  if(res.msgs.some(m=>/约亏 -/.test(m.html))) bad+=' 负的约亏';
  // 严格模式:确认框只在 ⚠️ 且 gap > 门槛 × 1.6 时弹,而且这时一定弹
  const wantDialog=k==='warn'&&L.gap>L.thr*1.6;
  if(dialog!==wantDialog) bad+=` 确认框${dialog?'不该弹':'该弹没弹'}`;
  if(dialog) acc.dialogs++;
  if(bad){ acc.verdictBad++; if(acc.ex.length<8) acc.ex.push({no:pr.no,bad,L,msgs:res.msgs.map(m=>m.kind+':'+m.html.slice(0,90))}); }
  if(k==='warn'||k==='doubt') acc.counted++;
  if(acc.samples){ if(!acc.samples.warn&&w) acc.samples.warn=w.html; if(!acc.samples.net&&k==='net'&&d) acc.samples.net=d.html; }
  if(k==='warn') acc.warn++;
  if(playLow) acc.lowPlayed++;
}

(async()=>{
  const srv=await serve(), base='http://127.0.0.1:'+srv.address().port;
  const browser=await pw.chromium.launch(CHROMIUM?{executablePath:CHROMIUM}:{});
  try{
    console.log(`\n用例 1 [desktop 1280x800] 网络那条路:教练开、托管关、严格模式开,打 ${ROUNDS} 局`);
    {
      const {ctx,p,errors,consoleErrs,dialogs}=await open(browser,base,false);
      await p.waitForFunction(e=>!!(window.__ENGINES&&window.__ENGINES[e]),ENG,{timeout:60000}).catch(()=>{});
      ok(await p.evaluate(e=>!!(window.__ENGINES&&window.__ENGINES[e]&&window.__ENGINES[e].coachEval),ENG),`window.__ENGINES['${ENG}'] 已注册且带 coachEval`);
      const acc={asks:0,hintBad:0,tagBad:0,low:0,verdictBad:0,noLast:0,kinds:{},counted:0,warn:0,lowPlayed:0,netTagOld:0,dialogs:0,ex:[],samples:{}};
      for(let k=0;k<ROUNDS;k++){
        await startRound(p,k);
        let idx=0; acc.counted=0;
        for(let guard=0;guard<4000;guard++){
          const s=await gst(p);
          if(s.ended) break;
          if(s.my){ await humanTurn(p,true,idx++,acc,dialogs); continue; }
          await p.waitForTimeout(25);
        }
        await until(p,s=>s.endScreen,60000,'第 '+(k+1)+' 局结算页');
        const rv=await p.evaluate(()=>{ const G=window.__G(); const ov=document.getElementById('overlay').textContent;
          return {notes:G.coachNotes.length,real:G.coachNotes.filter(n=>!n.doubt).length,listed:(ov.match(/第\d+墩:你出/g)||[]).length,ov:ov.slice(0,400)}; });
        ok(rv.notes===acc.counted,`第 ${k+1} 局:coachNotes ${rv.notes} 条 = ⚠️ + 存疑 ${acc.counted} 次(🤔 网络那类不进复盘)`);
        ok(rv.listed<=Math.min(3,rv.real),`第 ${k+1} 局复盘列的失误 ${rv.listed} 条(≤ 计入的 ${rv.real},最多 3)`);
      }
      ok(acc.asks>0&&acc.hintBad===0,`问六六 ${acc.asks} 次,提示 = 网络那手(不符 ${acc.hintBad})${acc.ex.length?' 例 '+JSON.stringify(acc.ex.slice(0,2)):''}`);
      ok(acc.tagBad===0,`建议单首选标签按网络把握(不符 ${acc.tagBad};其中把握低 ${acc.low} 次)`);
      ok(acc.noLast===0,`每手都有判定记录(缺 ${acc.noLast})`);
      ok(acc.verdictBad===0,`判定与消息对得上(不符 ${acc.verdictBad}):${JSON.stringify(acc.kinds)},故意出低概率牌 ${acc.lowPlayed} 手`);
      if(acc.verdictBad) console.log('    例:',JSON.stringify(acc.ex.filter(e=>e.bad).slice(0,4)));
      ok(acc.lowPlayed>0&&Object.keys(acc.kinds).some(k=>k!=='null'),'故意出的低概率牌里至少有一手被教练说了(⚠️ 或 🤔)');
      console.log(`  严格模式确认框 ${acc.dialogs} 次(都在 ⚠️ 且 gap > 门槛 × 1.6 时,逐手对过)`);
      const txt=h=>h.replace(/<br>|<\/div>/g,' / ').replace(/<[^>]+>/g,'').replace(/\s+/g,' ').trim();
      for(const [k,h] of Object.entries(acc.samples)) console.log(`  消息样例 ${k}:${txt(h)}`);
      const ms=await p.evaluate(()=>window.__coachMs||[]);
      const srt=ms.slice().sort((a,b)=>a-b);
      console.log(`  教练每次评估(网络 + 引擎 + 判定 / 建议单)${ms.length} 次:平均 ${(ms.reduce((a,x)=>a+x,0)/Math.max(1,ms.length)).toFixed(1)} ms,中位 ${srt[srt.length>>1]} ms,p95 ${srt[Math.floor(srt.length*0.95)]} ms,最大 ${srt[srt.length-1]} ms`);
      const st=await p.evaluate(e=>{ const s=window.__ENGINES[e].stat; return {coach:s.coach,coachSkip:s.coachSkip,coachMs:s.coachMs,fallback:s.fallback}; },ENG);
      console.log(`  网络 coachEval ${st.coach} 次(null ${st.coachSkip}),平均 ${(st.coachMs/Math.max(1,st.coach+st.coachSkip)).toFixed(2)} ms;牌桌降级 ${st.fallback}`);
      ok(st.coachSkip===0&&st.fallback===0,'coachEval 没有返回 null、牌桌没有降级');
      ok(!errors.length,'没有 pageerror / 请求失败'+(errors.length?':'+errors.slice(0,3).join(' | '):''));
      ok(!consoleErrs.length,'没有 console 报错'+(consoleErrs.length?':'+consoleErrs.slice(0,3).join(' | '):''));
      await ctx.close();
    }
    console.log(`\n用例 2 [desktop] 掐掉 ${ENG}.f32:网络没就绪 → 教练走原来那条路(内置引擎首选)`);
    {
      const {ctx,p,errors,consoleErrs,dialogs}=await open(browser,base,true);
      await p.waitForTimeout(1500);
      ok(!await p.evaluate(e=>!!(window.__ENGINES&&window.__ENGINES[e]),ENG),'网络没有注册');
      const acc={asks:0,hintBad:0,lastOld:0,oldWarn:0,netTagOld:0,ex:[]};
      await startRound(p,0);
      let idx=0;
      for(let guard=0;guard<4000&&idx<10;guard++){
        const s=await gst(p); if(s.ended) break;
        if(s.my){ await humanTurn(p,false,idx++,acc,dialogs); continue; }
        await p.waitForTimeout(25);
      }
      ok(acc.asks>=5&&acc.hintBad===0,`问六六 ${acc.asks} 次,提示 = 块① 引擎首选(不符 ${acc.hintBad})${acc.hintBad?' 例 '+JSON.stringify(acc.ex.slice(0,2)):''}`);
      ok(acc.netTagOld===0,`建议单没有「我会出」标签(出现 ${acc.netTagOld} 次)`);
      ok(acc.lastOld===0,'没有走网络那条路的判定记录(window.__coachLast)');
      console.log(`  故意出的牌里,原来那条路报了 ⚠️ ${acc.oldWarn} 次`);
      ok(!errors.length,'没有 pageerror'+(errors.length?':'+errors.slice(0,3).join(' | '):''));
      ok(!consoleErrs.length,'没有(权重请求之外的)console 报错'+(consoleErrs.length?':'+consoleErrs.slice(0,3).join(' | '):''));
      await ctx.close();
    }
  } finally { await browser.close(); srv.close(); }
  console.log(fails.length?`\n失败 ${fails.length} 项`:'\n全部通过');
  process.exit(fails.length?1:0);
})().catch(e=>{ console.error(e); process.exit(2); });
