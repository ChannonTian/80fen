/* ai3/bury-export.js —— 扣底训练数据导出:把 open-data 的扣底样本按「随机顺序的教师强制」展开成逐步的特征行(ai3/bury-feat.js),给 bury-train.py。
 *   node ai3/bury-export.js <open-data 目录> <输出目录> [K=2]
 * 训练集(种子划分 0)每条样本展开 K 个随机顺序(8 张引擎埋的牌的随机排列),验证集(划分 1)展开 1 个顺序;测试集(划分 2)不导出(评估走 bury-eval.js 的整段解码)。
 * 每个(样本,顺序,步)一行:S(150 字节)、候选(牌槽 1 字节 + 稠密 15 字节)、目标集掩码(候选下标 → 位,int64:这一步「引擎埋了、且还没挑」的牌种)。
 * 输出(<输出目录>/train、/val):S.bin(行 × 150)CS.bin(候选牌槽,1 字节)CDN.bin(候选稠密 15 字节;完整候选行 = 牌槽 one-hot 54 + 这 15)T.bin(int64 目标集掩码)M.bin(int32 × 2:nc,coff);
 * 输出目录根下 layout.json(维数 / 缩放 / 步数)。同一样本的 K 个顺序、同一顺序的 8 步在文件里连续。*/
'use strict';
const fs=require('fs'), path=require('path');
const BF=require('./bury-feat.js'), OD=require('./open-data.js'), K0=require('./kernel.js');
const dir=process.argv[2], out=process.argv[3], KP=+(process.argv[4]||2);
const files=fs.readdirSync(dir).filter(f=>/^bury-\d+\.bin$/.test(f)).sort((a,b)=>parseInt(a.slice(5))-parseInt(b.slice(5)));
const S=new Uint8Array(BF.SD), C=new Uint8Array(64*BF.CD);
const W={};
for(const name of ['train','val']){ fs.mkdirSync(path.join(out,name),{recursive:true}); W[name]={fd:{},n:0,nc:0,bufs:{S:[],CS:[],CDN:[],T:[],M:[]},bytes:0}; }
const flush=(w,name,final)=>{
  for(const k of Object.keys(w.bufs)){ if(!w.bufs[k].length) continue; const f=path.join(out,name,k+'.bin');
    if(!w.fd[k]) w.fd[k]=fs.openSync(f,'w'); fs.writeSync(w.fd[k],Buffer.concat(w.bufs[k])); w.bufs[k]=[]; }
  if(final) for(const k in w.fd) fs.closeSync(w.fd[k]);
};
let bad=0, nS={train:0,val:0};
const t0=Date.now();
for(const f of files){
  const buf=fs.readFileSync(path.join(dir,f));
  for(let o=0;o+OD.BURY_REC<=buf.length;o+=OD.BURY_REC){
    const r=OD.readBury(buf,o), sp=OD.split(r.seed);
    if(sp===2) continue;
    const name=sp===0?'train':'val', w=W[name], kk=sp===0?KP:1;
    for(let v=0;v<kk;v++){
      const rng=K0.makeRng((r.seed*2654435761+v*40503+1)>>>0), ord=r.chosen.slice();
      for(let i=7;i>0;i--){ const j=(rng()*(i+1))|0; const x=ord[i]; ord[i]=ord[j]; ord[j]=x; }
      const ctx=BF.mkCtx(r.types,r.ts,r.rank);
      let ok=true; const rows=[];
      for(let i=0;i<8;i++){
        const nc=BF.step(ctx,S,C);
        const tgt=new Set(ord.slice(i).map(t=>ctx.tab.slot[t]));
        let mask=0n, hit=0;
        for(let j=0;j<nc;j++) if(tgt.has(ctx.cslot[j])){ mask|=1n<<BigInt(j); hit++; }
        if(hit!==tgt.size){ ok=false; break; }
        rows.push({S:Uint8Array.from(S),nc,cs:Uint8Array.from(ctx.cslot.subarray(0,nc)),cd:Uint8Array.from({length:nc*15},(_,x)=>C[((x/15)|0)*BF.CD+54+x%15]),mask});
        const sl=ctx.tab.slot[ord[i]]; const j=Array.prototype.indexOf.call(ctx.cslot.subarray(0,nc),sl); BF.take(ctx,j);
      }
      if(!ok){ bad++; continue; }
      for(const x of rows){
        w.bufs.S.push(Buffer.from(x.S)); w.bufs.CS.push(Buffer.from(x.cs)); w.bufs.CDN.push(Buffer.from(x.cd));
        const tb=Buffer.alloc(8); tb.writeBigInt64LE(x.mask); w.bufs.T.push(tb);
        const mb=Buffer.alloc(8); mb.writeInt32LE(x.nc,0); mb.writeInt32LE(w.nc,4); w.bufs.M.push(mb);
        w.nc+=x.nc; w.n++; nS[name]++;
      }
      w.bytes++;
    }
    if(w.bufs.S.length>200000) flush(w,name);
  }
}
for(const name of ['train','val']) flush(W[name],name,true);
fs.writeFileSync(path.join(out,'layout.json'),JSON.stringify({SD:BF.SD,CD:BF.CD,sscale:Array.from(BF.SSCALE),cscale:Array.from(BF.CSCALE),steps:nS,bad,K:KP}));
console.log('steps',nS,'bad',bad,(Date.now()-t0)/1000,'s');
