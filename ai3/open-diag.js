/* ai3/open-diag.js —— 只看「开局决策换成网络」本身对结果的影响(不经 ai-h2h 的引擎对手):同种子、同整场状态,
 * 一方的开局决策器 = 网络(扣底 / 亮主任选),另一方 = 引擎,打牌两边都用 net-rl1 argmax(内核);对照 = 四家都是引擎的同一局。
 *   node ai3/open-diag.js run <种子起点> <局数> <输出前缀> [--bid=<目录>] [--bury=<目录>] [--nproc=4] [--rb=scramble|off|redeal] [--hint=1(骰子边际取引擎提示,与权重无关)]
 * 每个种子两个方向(网络在队 0 / 队 1),各记「该队」在 网络开局 / 引擎开局 下的净分差(分 / 局)与级数效用(ai3/rl/lib.js utility)。
 * 汇总:node ai3/open-diag.js sum <输出前缀>。差 = 网络开局 − 引擎开局,>0 说明网络开局对网络那队更好。同种子配对,只有开局不一样的局才有差 → 单列。 */
'use strict';
const fs=require('fs'), path=require('path'), cp=require('child_process');
const a=process.argv.slice(2);
const opt=k=>{ const x=a.find(s=>s.startsWith('--'+k+'=')); return x?x.slice(k.length+3):undefined; };
if(a[0]==='sum'){
  const rows=[]; for(const f of fs.readdirSync(path.dirname(a[1]+'x'))) if(f.startsWith(path.basename(a[1]))&&f.endsWith('.jsonl')) for(const l of fs.readFileSync(path.join(path.dirname(a[1]+'x'),f),'utf8').split('\n')) if(l) rows.push(JSON.parse(l));
  const st=(arr)=>{ const n=arr.length, m=arr.reduce((s,x)=>s+x,0)/n, v=arr.reduce((s,x)=>s+(x-m)*(x-m),0)/n; return {n,mean:m,se:Math.sqrt(v/n)}; };
  const all=rows.map(r=>r.dp), allL=rows.map(r=>r.du), diff=rows.filter(r=>r.diffOpen);
  const f=x=>`${x.mean.toFixed(3)} ±${x.se.toFixed(3)}`;
  console.log(`局(种子×方向)${rows.length};开局不同 ${diff.length}(${(100*diff.length/rows.length).toFixed(2)}%)`);
  console.log(`网络开局 − 引擎开局:分/局 ${f(st(all))};级数效用/局 ${f(st(allL))}`);
  if(diff.length){ console.log(`  仅开局不同的局:分 ${f(st(diff.map(r=>r.dp)))};级数效用 ${f(st(diff.map(r=>r.du)))}`);
    const by=(k)=>{ const g={}; for(const r of diff){ const c=r[k]; (g[c]=g[c]||[]).push(r); } for(const c of Object.keys(g)) console.log(`    ${k}=${c}: ${g[c].length} 局,分差均值 ${(g[c].reduce((s,r)=>s+r.dp,0)/g[c].length).toFixed(2)},级数效用 ${(g[c].reduce((s,r)=>s+r.du,0)/g[c].length).toFixed(3)}`); };
    by('kind'); }
  process.exit(0);
}
const OD=require('./open-data.js'), OP=require('./opening.js'), L=require('./rl/lib.js');
const SD0=+a[1], N=+a[2], prefix=a[3], NP=+(opt('nproc')||4);
if(a[0]==='run'&&!process.env.DIAG_SHARD){
  fs.mkdirSync(path.dirname(prefix),{recursive:true});
  let alive=NP;
  for(let k=0;k<NP;k++){
    const p=cp.spawn(process.execPath,[__filename,...a],{stdio:'inherit',env:{...process.env,DIAG_SHARD:k+'/'+NP}});
    p.on('exit',()=>{ if(--alive===0) cp.spawnSync(process.execPath,[__filename,'sum',prefix],{stdio:'inherit'}); });
  }
}else{
  const [sk,sn]=process.env.DIAG_SHARD.split('/').map(Number);
  const E=OD.loadE(), ON=require('./open-net.js');
  const eng=OP.engineDecider(E,'ui'), net=ON.netDeciders(E,{bidDir:opt('bid'),buryDir:opt('bury'),hintMargin:opt('hint')==='1'?true:undefined});
  const pol=L.mkPolicy(path.join(__dirname,'out','net-rl1')), roles=[0,1,2,3].map(()=>({pol,sample:false,record:false}));
  const rb=opt('rb')||'scramble', outF=prefix+'-'+sk+'.jsonl', lines=[];
  const play=op=>{ const {res}=L.playKernelGame(op,roles,null,0,null); return res; };
  const score=(res,team)=>({u:L.utility(res,team,res.declTeam),p:(res.declTeam===team?200-res.total:res.total)-(res.declTeam===team?res.total:200-res.total)});
  const key=op=>[op.ts,op.declSeat,op.declStrength,op.kT.join(),op.redeals].join('|');
  for(let s=SD0+1+sk;s<=SD0+N;s+=sn){
    const M=OP.sampleMatch(E.rng(s*31+7));
    const A=OP.run(E,s,M,{deciders:()=>eng,fullRebel:rb}), rA=play(A);
    for(const team of [0,1]){
      const B=OP.run(E,s,M,{deciders:q=>q%2===team?net:eng,fullRebel:rb});
      const diffOpen=key(A)!==key(B);
      let kind='same'; if(diffOpen) kind=A.ts!==B.ts?'trump':A.declSeat!==B.declSeat?'declarer':A.declStrength!==B.declStrength?'strength':A.redeals!==B.redeals?'redeal':'bury';
      const sa=score(rA,team), sb=diffOpen?score(play(B),team):sa;
      lines.push(JSON.stringify({seed:s,team,diffOpen,kind,dp:sb.p-sa.p,du:sb.u-sa.u}));
    }
  }
  fs.writeFileSync(outF,lines.join('\n')+'\n');
}
