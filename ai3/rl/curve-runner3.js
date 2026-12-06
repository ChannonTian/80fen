/* ai3/rl/curve-runner3.js —— 阶段 3 强度曲线:对 <root>/ckpt/c*(每个是 {play,bid,bury} 三件套)里还没量过的检查点(按训练局数先后)各量两件事,追加进 <root>/curve.tsv(和 --md 指定的 status 文件末尾):
 *   b. 对参考三件套(net-rl1 + bid-v3 + bury-v1):ai3/rl/eval-vs3.js,真实开局 + 打牌全 argmax,配对种子(换座位)--n 个种子 × 2,从 seed 100000000 起,
 *   a. 对 v0.7.67 引擎:OPEN=real PNET=<ckpt>/play PBID=<ckpt>/bid PBURY=<ckpt>/bury test/ai-h2h.js 80fen-test.html <old.html> --eng,同一段种子 1000000 起 1 × 350(每个检查点同一段,曲线才可比)。
 * 自动保护:对参考三件套连续两个非零号检查点 < --guard(默认 -3)分/局 → 写 <root>/STOP 并写日志。常驻 1 个核,直到 STOP 且没有待量检查点。 */
'use strict';
const fs=require('fs'), path=require('path'), cp=require('child_process');
const arg=(k,d)=>{ const a=process.argv.find(x=>x.startsWith('--'+k+'=')); return a?a.slice(k.length+3):d; };
const ROOT=path.resolve(arg('root','ai3/out/rl')), N=+arg('n','4000'), GUARD=+arg('guard','-3'), MD=arg('md',''), REF=arg('ref','ai3/out/ref3'), OLDH=arg('oldhtml','ai3/out/old-v0767.html'), ENG=+arg('eng','350');
const SKIPENG=arg('noeng','0')==='1', NEWH=arg('newhtml','80fen-test.html');   // --newhtml(2b 加):ai-h2h 新方页面用一份冻结的拷贝(默认 = 工作区里的 80fen-test.html,与原来相同)
const REPO=path.resolve(__dirname,'..','..');
const TSV=path.join(ROOT,'curve.tsv'), HDR='ckpt\titer\tgames\twall\tref_pts\tref_se\tref_lv\tref_lvse\teng_pts\teng_se\teng_lv\teng_lvse\n';
if(!fs.existsSync(TSV)) fs.writeFileSync(TSV,HDR);
const sleep=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
const done=()=>new Set(fs.readFileSync(TSV,'utf8').split('\n').slice(1).filter(Boolean).map(l=>l.split('\t')[0]));
const log=m=>{ console.log(new Date().toISOString()+' '+m); };
const t00=Date.now();
function run(cmd,args,env){ return cp.execFileSync(cmd,args,{cwd:REPO,env:{...process.env,...env},maxBuffer:1<<26}).toString(); }
for(;;){
  const dir=path.join(ROOT,'ckpt'); const todo=fs.existsSync(dir)?fs.readdirSync(dir).filter(f=>/^c\d+$/.test(f)&&fs.existsSync(path.join(dir,f,'meta.json'))&&!done().has(f)).sort():[];
  if(!todo.length){ if(fs.existsSync(path.join(ROOT,'STOP'))) break; sleep(30000); continue; }
  const name=todo[0], cd=path.join(dir,name), meta=JSON.parse(fs.readFileSync(path.join(cd,'meta.json'),'utf8')); const t0=Date.now();
  let b,a={pts:NaN,ptsSE:NaN,lv:NaN,lvSE:NaN};
  try{ b=JSON.parse(run(process.execPath,['ai3/rl/eval-vs3.js',`--new=${cd}`,`--old=${REF}`,'--seed0=100000000',`--n=${N}`]).split('\n')[0]); }catch(e){ log('eval-vs 失败 '+e.message.slice(0,200)); sleep(60000); continue; }
  log(`${name} 对参考三件套:${b.pts.toFixed(2)} ±${b.ptsSE.toFixed(2)} 分/局`);
  if(!SKIPENG){
    try{ const out=run(process.execPath,['test/ai-h2h.js',NEWH,OLDH,String(ENG)],{SEED0:'1000000',OPEN:'real',PNET:path.join(cd,'play'),PBID:path.join(cd,'bid'),PBURY:path.join(cd,'bury')});
      const m=out.match(/新版净胜 ([-+\d.]+) 分\/局\s+\(SE ([\d.]+)/), l=out.match(/新版净升 ([-+\d.]+) 级\/局\s+\(SE ([\d.]+)/), g=out.match(/内核同步不符 (\d+)/);
      a={pts:+m[1],ptsSE:+m[2],lv:+l[1],lvSE:+l[2],nsync:g?+g[1]:null};
    }catch(e){ log('h2h 失败 '+e.message.slice(0,200)); }
  }
  const f=x=>Number.isFinite(x)?x.toFixed(3):'NaN';
  const row=[name,meta.iter,meta.games,((Date.now()-t00)/3600000).toFixed(2)+'h',f(b.pts),f(b.ptsSE),f(b.lv),f(b.lvSE),f(a.pts),f(a.ptsSE),f(a.lv),f(a.lvSE)].join('\t')+'\n';
  fs.appendFileSync(TSV,row);
  if(MD) fs.appendFileSync(MD,`| ${name} | ${meta.games} | ${f(a.pts)} ±${f(a.ptsSE)} | ${f(a.lv)} ±${f(a.lvSE)} | ${f(b.pts)} ±${f(b.ptsSE)} | ${f(b.lv)} ±${f(b.lvSE)} | ${((Date.now()-t0)/60000).toFixed(0)} 分 |\n`);
  log(`${name} 完成:对引擎 ${f(a.pts)} ±${f(a.ptsSE)} 分/局 ${f(a.lv)} 级/局(nsync ${a.nsync});对参考三件套 ${f(b.pts)} ±${f(b.ptsSE)};用时 ${((Date.now()-t0)/60000).toFixed(1)} 分`);
  // 保护:连续两个非零号检查点对参考三件套 < GUARD
  const rows=fs.readFileSync(TSV,'utf8').split('\n').slice(1).filter(Boolean).map(l=>l.split('\t')).filter(r=>r[0]!=='c0000');
  if(rows.length>=2){ const l2=rows.slice(-2).map(r=>+r[4]); if(l2.every(x=>x<GUARD)){
    fs.writeFileSync(path.join(ROOT,'STOP'),`curve-runner: 对参考三件套 连续两个检查点 < ${GUARD}:${l2.join(', ')}(${rows.slice(-2).map(r=>r[0]).join(',')})\n`); log('保护触发,写 STOP'); } }
}
log('curve-runner 退出');
