#!/usr/bin/env node
/* 测试版「策略网络 nn-rl3」引擎(出牌 + 亮主 + 扣底三个网络)的浏览器端到端:真页面里托管打整局(v0.8.1 起它是默认引擎)。
 *
 *   node test/nn-engine-e2e.js [--rounds=2] [--only=desktop|phone]
 *
 * 用例 1(桌面 1280x800 + 手机 390x844):桌面用默认设置(四座 '' = 默认引擎),手机用 v0.8.1~v0.8.6 的老存档(四座手选 'nn-rl2',
 *   已不在可选表里 → 回落到默认 nn-rl3)。托管打 N 局,断言:引擎注册上了、nn 决策数 > 0、降级交还现引擎 = 0、
 *   牌谱的 engines 记成 nn-rl3、亮主网络真前向 bidNet > 0、扣底网络 bury > 0(托管四家都是 AI,总有网络扣底)、
 *   亮主 / 扣底 / 出牌的降级都是 0、没有 pageerror / console 报错、每局都走到结算。
 *   v0.8.8 起还查收官搜索:默认档位开着、Worker 起来了(egWorkerErr 为空)、有搜索结果来自 Worker、搜索出错 0。
 *   v0.8.9 起默认档 3(读牌网络猜牌),v0.8.10 起默认档 5(读牌 v2、≤ 12 张就搜):读牌权重载入(bel)、没有 belErr、没有一手退回 1 档(egBelMiss 0)。
 *   (页面计时器压缩 8 倍,等 Worker 的上限 6 秒也跟着变成 0.75 秒,机器忙时有几手等不到 → egLate,只打印不判失败。)
 * 用例 2:把 nn-rl3.f32 的请求掐掉 → 应当弹「加载失败」提示、各座位的亮主 / 扣底 / 出牌都按内置引擎照常打完一局、没有 pageerror。
 * 用例 2b:只掐掉 nn-rl3-bel.f32 → 引擎照常注册、收官搜索退回 1 档照样搜(belErr 有值、egBelMiss > 0、出错 0)、打完一局没有 pageerror。
 * 用例 3:三家 AI 手选历史版本 v0.7.67(engines/v0.7.67.js)→ 模块加载上、牌谱 engines 记成 v0.7.67、打完一局没报错。
 * 为什么起本地 http 服务:权重靠 fetch 取,file:// 下不行。
 * 牌谱绝不能传到收集表(10-25~10-31 测试局混进过真人数据),所以到 script.google.com 的请求一律掐掉。
 * 需要 Playwright(PLAYWRIGHT=… 指向包目录,CHROMIUM=… 指向浏览器可执行文件,同 play-ui-e2e.js)。
 * 页面计时器压缩 8 倍,AI 思考时间设 0。 */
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
const PAGE='80fen-test.html', ENG='nn-rl3', LSKEY='80fen-t-set';   // LSKEY = 80fen-test.html 的设置存档(LSP+'set')
const ROUNDS=+args.rounds||2;
const PHONE={isMobile:true,hasTouch:true,deviceScaleFactor:2};
// 第 5 项:存档里的 engineVer(桌面 = 默认;手机 = v0.8.1~v0.8.6 时手选过 nn-rl2 的老存档(已撤,回落到默认))
const VIEWS=[['desktop',1280,800,{},['','','','']],['phone',390,844,PHONE,['nn-rl2','nn-rl2','nn-rl2','nn-rl2']]].filter(v=>!args.only||v[0]===args.only);

function serve(){
  return new Promise(res=>{
    const types={'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.woff2':'font/woff2','.png':'image/png','.svg':'image/svg+xml','.webp':'image/webp','.f32':'application/octet-stream'};
    const srv=http.createServer((q,r)=>{
      const f=path.join(ROOT,decodeURIComponent(q.url.split('?')[0].split('#')[0]));
      if(!f.startsWith(ROOT)||!fs.existsSync(f)||fs.statSync(f).isDirectory()){r.writeHead(404);r.end();return;}
      r.writeHead(200,{'content-type':types[path.extname(f)]||'application/octet-stream'});fs.createReadStream(f).pipe(r);
    }).listen(0,'127.0.0.1',()=>res(srv));
  });
}

async function open(browser,base,w,h,opt,blockWeights,engVer,blockBel){
  const ctx=await browser.newContext({viewport:{width:w,height:h},...opt});
  await ctx.route('https://script.google.com/**',q=>q.abort());          // 牌谱上传:必须掐掉
  if(blockWeights) await ctx.route('**/engines/'+ENG+'.f32',q=>q.abort());
  if(blockBel) await ctx.route('**/engines/'+ENG+'-bel.f32*',q=>q.abort());   // 带 ?n=字节数
  const p=await ctx.newPage(), errors=[], consoleErrs=[];
  p.on('pageerror',e=>errors.push(e.message));
  p.on('console',m=>{ if(m.type()==='error'&&!/script\.google\.com/.test(m.location().url||'')&&!(blockWeights&&/nn-rl3\.f32/.test(m.location().url||''))&&!(blockBel&&/nn-rl3-bel\.f32/.test(m.location().url||''))) consoleErrs.push(m.text()); });
  p.on('response',r=>{ if(r.status()>=400) errors.push('请求失败 '+r.status()+' '+r.url().replace(base,'')); });
  p.on('dialog',d=>d.accept());
  await p.addInitScript(([key,ev])=>{
    const st=window.setTimeout; window.setTimeout=(f,t,...a)=>st(f,(t||0)/8,...a);
    try{ localStorage.setItem(key,JSON.stringify({engineVer:ev,aiThinkMin:0,aiThinkMax:0,trickHold:0,declWait:0})); }catch(e){}
    // 记下出现过的所有提示条文字(它只亮 ~2 秒 / 8)
    new MutationObserver(()=>{ const t=document.getElementById('toast'); if(t&&t.textContent) (window.__toasts=window.__toasts||[]).includes(t.textContent)||window.__toasts.push(t.textContent); })
      .observe(document,{subtree:true,childList:true,characterData:true,attributes:true});
  },[LSKEY,engVer||['','','','']]);
  await p.goto(base+'/'+PAGE); await p.waitForTimeout(300);
  return {ctx,p,errors,consoleErrs};
}
const gst=p=>p.evaluate(()=>{const G=window.__G&&window.__G(); const ov=document.getElementById('overlay');
  return G&&{ph:G.phase,ended:!!G.ended,tricks:G.tricks.length,
    endScreen:!!G.ended&&ov&&ov.style.display!=='none'&&!!ov.querySelector('[onclick*="__next"]')};});
async function until(p,fn,ms,what){ const t0=Date.now(); for(;;){ const s=await gst(p); if(s&&fn(s)) return s;
  if(Date.now()-t0>ms) throw new Error('等不到:'+what+' '+JSON.stringify(s)); await p.waitForTimeout(40); } }
/* 打 n 局:开局 → 托管 → 等结算页 → 下一局。每局返回结算页是否出现 */
async function playRounds(p,n){
  const done=[];
  for(let k=0;k<n;k++){
    if(k===0) await p.evaluate(()=>window.__start()); else await p.evaluate(()=>window.__next());
    await p.waitForTimeout(100);
    // 发牌 / 亮主阶段托管会接手(__setAuto 按当前阶段接着往下走)
    await p.evaluate(()=>{ if(!window.__G().auto) window.__setAuto(true); });
    for(let guard=0;guard<400;guard++){      // 托管中偶尔卡在「最后亮主」等你点:替它点
      const s=await gst(p); if(s.endScreen) break;
      if(s.ph==='finalDecl') await p.evaluate(()=>window.__skipDecl&&window.__skipDecl());
      await p.waitForTimeout(250);
    }
    const s=await until(p,s=>s.endScreen,120000,'第 '+(k+1)+' 局结算页');
    done.push(s.endScreen);
  }
  return done;
}
const fails=[];
const ok=(c,msg)=>{ console.log((c?'  通过 ':'  失败 ')+msg); if(!c) fails.push(msg); };

(async()=>{
  const srv=await serve(), base='http://127.0.0.1:'+srv.address().port;
  const browser=await pw.chromium.launch(CHROMIUM?{executablePath:CHROMIUM}:{});
  try{
    for(const [name,w,h,opt,ev] of VIEWS){
      console.log(`\n用例 1 [${name} ${w}x${h}] 存档 engineVer=${JSON.stringify(ev)}(应当四座都是 ${ENG}),托管打 ${ROUNDS} 局`);
      const {ctx,p,errors,consoleErrs}=await open(browser,base,w,h,opt,false,ev);
      await p.waitForFunction(e=>!!(window.__ENGINES&&window.__ENGINES[e]),ENG,{timeout:60000}).catch(()=>{});
      const reg=await p.evaluate(e=>!!(window.__ENGINES&&window.__ENGINES[e]),ENG);
      ok(reg,`window.__ENGINES['${ENG}'] 已注册`);
      if(reg){
        const t0=Date.now(); const done=await playRounds(p,ROUNDS);
        const st=await p.evaluate(e=>{const s=window.__ENGINES[e].stat; return {lead:s.lead,follow:s.follow,fallback:s.fallback,skips:s.skips,ms:s.ms,over:s.policy.over,trunc:s.policy.trunc,
          bid:s.bid,bidNet:s.bidNet,bidMs:s.bidMs,bury:s.bury,buryMs:s.buryMs,buryFallback:s.buryFallback,openFallback:s.openFallback,openSkips:s.openSkips,
          egMode:window.__ENGINES[e].eg,eg:s.eg,egChg:s.egChg,egMs:s.egMs,egMaxMs:s.egMaxMs,egFail:s.egFail,egWorker:s.egWorker,egLate:s.egLate,egWorkerErr:s.egWorkerErr,bel:s.bel,belErr:s.belErr,egBelMiss:s.egBelMiss};},ENG);
        ok(done.length===ROUNDS&&done.every(Boolean),`${ROUNDS} 局都走到结算页(${((Date.now()-t0)/1000).toFixed(0)}s)`);
        ok(st.lead+st.follow>0,`nn 决策 ${st.lead+st.follow}(领出 ${st.lead} / 跟牌 ${st.follow})`);
        ok(st.fallback===0,`出牌降级交还现引擎 ${st.fallback} ${JSON.stringify(st.skips)}`);
        ok(st.bidNet>0,`亮主网络真前向 bidNet ${st.bidNet}(被问 bid ${st.bid})`);
        ok(st.bury>0,`扣底网络 bury ${st.bury}`);
        ok(st.openFallback===0,`亮主降级 openFallback ${st.openFallback} ${JSON.stringify(st.openSkips)}`);
        ok(st.buryFallback===0,`扣底降级 buryFallback ${st.buryFallback}`);
        ok(st.egMode>=1&&st.egWorkerErr==null&&st.egWorker>0&&st.egFail===0,
          `收官搜索 档 ${st.egMode}:Worker ${st.egWorkerErr==null?'正常':'失败 '+st.egWorkerErr},搜 ${st.eg} 步(来自 Worker ${st.egWorker}),改判 ${st.egChg},出错 ${st.egFail},等不到 ${st.egLate};平均 ${(st.egMs/Math.max(1,st.eg)).toFixed(0)} ms/步,最长 ${st.egMaxMs.toFixed(0)} ms`);
        ok(st.egMode===5&&st.bel&&st.belErr==null&&st.egBelMiss===0,`读牌网络:档 ${st.egMode},载入 ${st.bel},出错 ${st.belErr},退回 1 档 ${st.egBelMiss} 手`);
        const recEng=await p.evaluate(()=>window.__G().engines);
        ok(JSON.stringify(recEng)===JSON.stringify([ENG,ENG,ENG,ENG]),`牌谱 engines 记成 ${JSON.stringify(recEng)}`);
        console.log(`  浏览器内 declPre ${(st.bidMs/Math.max(1,st.bid)).toFixed(3)} ms/次(${st.bid} 次,真前向 ${st.bidNet}),aiDiscard ${(st.buryMs/Math.max(1,st.bury)).toFixed(2)} ms/次(${st.bury} 次)`);
        console.log(`  浏览器内 ${(st.ms/Math.max(1,st.lead+st.follow)).toFixed(2)} ms/决策(含重建状态);候选超 cap ${st.over},截断 ${st.trunc}`);
      }
      ok(!errors.length,'没有 pageerror / 请求失败'+(errors.length?':'+errors.slice(0,3).join(' | '):''));
      ok(!consoleErrs.length,'没有 console 报错'+(consoleErrs.length?':'+consoleErrs.slice(0,3).join(' | '):''));
      await ctx.close();
    }
    console.log(`\n用例 2 [desktop] 掐掉 ${ENG}.f32 的请求:提示加载失败,座位按内置引擎出牌`);
    {
      const {ctx,p,errors,consoleErrs}=await open(browser,base,1280,800,{},true);
      await p.waitForFunction(()=>(window.__toasts||[]).some(t=>/加载失败/.test(t)),null,{timeout:30000}).catch(()=>{});
      const info=await p.evaluate(e=>({toasts:window.__toasts||[],reg:!!(window.__ENGINES&&window.__ENGINES[e]),
        wait:!!(window.__ENGINE_WAIT&&window.__ENGINE_WAIT[e]),tag:!![...document.scripts].find(s=>/nn-rl3\.js/.test(s.src))}),ENG);
      ok(info.toasts.some(t=>/加载失败/.test(t)),'弹出加载失败提示:'+JSON.stringify(info.toasts.filter(t=>/加载/.test(t))));
      ok(!info.reg,'引擎没有注册');
      ok(!info.wait&&!info.tag,'等待项与 script 标签已清掉(之后能重试)');
      const done=await playRounds(p,1);
      ok(done.length===1&&done[0],'内置引擎照常打完一局到结算页(亮主 / 扣底 / 出牌都按内置引擎)');
      ok(!await p.evaluate(e=>!!(window.__ENGINES&&window.__ENGINES[e]),ENG),'打完之后引擎仍没有注册(没有半吊子的网络)');
      ok(!errors.length,'没有 pageerror'+(errors.length?':'+errors.slice(0,3).join(' | '):''));
      ok(!consoleErrs.length,'没有(权重请求之外的)console 报错'+(consoleErrs.length?':'+consoleErrs.slice(0,3).join(' | '):''));
      await ctx.close();
    }
    console.log(`\n用例 2b [desktop] 只掐掉 ${ENG}-bel.f32:引擎照常,收官搜索退回 1 档`);
    {
      const {ctx,p,errors,consoleErrs}=await open(browser,base,1280,800,{},false,null,true);
      await p.waitForFunction(e=>!!(window.__ENGINES&&window.__ENGINES[e]),ENG,{timeout:60000}).catch(()=>{});
      const done=await playRounds(p,1);
      const st=await p.evaluate(e=>{const x=window.__ENGINES[e]; return x&&{mode:x.eg,bel:x.stat.bel,belErr:x.stat.belErr,miss:x.stat.egBelMiss,eg:x.stat.eg,fail:x.stat.egFail,wk:x.stat.egWorkerErr,fb:x.stat.fallback};},ENG);
      ok(done.length===1&&done[0],'打完一局到结算页');
      ok(!!st&&!st.bel&&!!st.belErr&&st.miss>0&&st.eg>0&&st.fail===0&&st.wk==null&&st.fb===0,'退回 1 档照样搜:'+JSON.stringify(st));
      ok(!errors.length,'没有 pageerror'+(errors.length?':'+errors.slice(0,3).join(' | '):''));
      ok(!consoleErrs.length,'没有(读牌权重请求之外的)console 报错'+(consoleErrs.length?':'+consoleErrs.slice(0,3).join(' | '):''));
      await ctx.close();
    }
    console.log(`\n用例 3 [desktop] 三家 AI 手选 v0.7.67(历史版本模块),托管打一局`);
    {
      const {ctx,p,errors,consoleErrs}=await open(browser,base,1280,800,{},false,['','v0.7.67','v0.7.67','v0.7.67']);
      await p.waitForFunction(e=>!!(window.__ENGINES&&window.__ENGINES['v0.7.67']&&window.__ENGINES[e]),ENG,{timeout:60000}).catch(()=>{});
      ok(await p.evaluate(()=>!!(window.__ENGINES&&window.__ENGINES['v0.7.67'])),"window.__ENGINES['v0.7.67'] 已注册");
      const done=await playRounds(p,1);
      ok(done.length===1&&done[0],'打完一局到结算页');
      const recEng=await p.evaluate(()=>window.__G().engines);
      ok(JSON.stringify(recEng)===JSON.stringify([ENG,'v0.7.67','v0.7.67','v0.7.67']),`牌谱 engines 记成 ${JSON.stringify(recEng)}(你这一家托管 = 默认网络)`);
      ok(!errors.length,'没有 pageerror'+(errors.length?':'+errors.slice(0,3).join(' | '):''));
      ok(!consoleErrs.length,'没有 console 报错'+(consoleErrs.length?':'+consoleErrs.slice(0,3).join(' | '):''));
      await ctx.close();
    }
  } finally { await browser.close(); srv.close(); }
  console.log(fails.length?`\n失败 ${fails.length} 项`:'\n全部通过');
  process.exit(fails.length?1:0);
})().catch(e=>{ console.error(e); process.exit(2); });
