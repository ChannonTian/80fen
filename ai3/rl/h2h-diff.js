/* ai3/rl/h2h-diff.js —— 两次 ai-h2h 运行(同一批种子、同一个旧版)逐种子配对,量「B 比 A 多赢多少」。
 * 两边都要用 DUMP=<文件> 跑(每个种子一行 {s,d:[两副新版净分差],lv:[两副新版净升级差]})。
 *   node ai3/rl/h2h-diff.js "A1.jsonl,A2.jsonl" "B1.jsonl,B2.jsonl"
 * 单位与 ai-h2h 的「新版净胜 分/局 / 净升 级/局」一致:每个种子 x = (ΣB − ΣA)/2/2。
 * 只用两边都有两副完整结果的种子。 */
'use strict';
const fs=require('fs');
function load(list){
  const m=new Map();
  for(const f of list.split(',')) for(const line of fs.readFileSync(f,'utf8').split('\n')){
    if(!line.trim()) continue; const r=JSON.parse(line); if(r.d.length===2&&r.lv.length===2) m.set(r.s,r);
  }
  return m;
}
const A=load(process.argv[2]), B=load(process.argv[3]);
const xs=[], ls=[], as=[], bs=[]; let same=0;
for(const [s,b] of B){ const a=A.get(s); if(!a) continue;
  const pa=(a.d[0]+a.d[1])/4, pb=(b.d[0]+b.d[1])/4;
  xs.push(pb-pa); ls.push((b.lv[0]+b.lv[1]-a.lv[0]-a.lv[1])/4); as.push(pa); bs.push(pb);
  if(a.d[0]===b.d[0]&&a.d[1]===b.d[1]) same++;
}
const ms=v=>{ const n=v.length, m=v.reduce((x,y)=>x+y,0)/n, sd=Math.sqrt(v.reduce((x,y)=>x+(y-m)*(y-m),0)/n); return [m,sd/Math.sqrt(n)]; };
const n=xs.length, [mx,sx]=ms(xs), [ml,sl]=ms(ls), [ma,sa]=ms(as), [mb,sb]=ms(bs);
console.log(`配对种子 ${n}(两边结果完全相同 ${same})`);
console.log(`  A 对旧版 ${ma.toFixed(2)} ±${sa.toFixed(2)} 分/局   B 对旧版 ${mb.toFixed(2)} ±${sb.toFixed(2)}`);
console.log(`  B − A  ${mx>=0?'+':''}${mx.toFixed(2)} ±${sx.toFixed(2)} 分/局   ${ml>=0?'+':''}${ml.toFixed(3)} ±${sl.toFixed(3)} 级/局`);
