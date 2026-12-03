/* ai3/bid-export.js —— 亮主训练数据导出:open-data 的 bid-*.bin → 特征行(ai3/bid-feat.js),给 bid-train.py。
 *   node ai3/bid-export.js <open-data 目录> <输出目录>
 * 训练集(种子划分 0)→ <输出>/train,验证集(划分 1)→ <输出>/val;测试集(划分 2)不导出(评估走 bid-eval.js,直接读原始记录)。
 * 输出:S.bin(n × SD 字节)C.bin(候选数合计 × CD 字节)M.bin(int32 × 5:nc,coff,标签(0 = 不动,i+1 = 第 i 个合法选项),flags(bit0 = 有边际分标签,bit1 = 加固),边际分×4)
 *   W.bin(float32:样本权重,被抽样留下的「不动」= 1/PNULL,其余 1)+ layout.json(维数 / 缩放 / 花色置换下标)。*/
'use strict';
const fs=require('fs'), path=require('path');
const BF=require('./bid-feat.js'), OD=require('./open-data.js');
const dir=process.argv[2], out=process.argv[3];
const files=fs.readdirSync(dir).filter(f=>/^bid-\d+\.bin$/.test(f)).sort((a,b)=>parseInt(a.slice(4))-parseInt(b.slice(4)));
const VER=+(process.env.BID_FEATVER||3), CDV=BF.CDV(VER);
const S=new Uint8Array(BF.SD), C=new Uint8Array(32*CDV);
const W={};
for(const name of ['train','val']){ fs.mkdirSync(path.join(out,name),{recursive:true}); W[name]={fd:{},n:0,nc:0,bufs:{S:[],C:[],M:[],W:[]}}; }
const flush=(w,name,final)=>{
  for(const k of Object.keys(w.bufs)){ if(!w.bufs[k].length) continue; const f=path.join(out,name,k+'.bin');
    if(!w.fd[k]) w.fd[k]=fs.openSync(f,'w'); fs.writeSync(w.fd[k],Buffer.concat(w.bufs[k])); w.bufs[k]=[]; }
  if(final) for(const k in w.fd) fs.closeSync(w.fd[k]);
};
let maxNc=0; const t0=Date.now();
for(const f of files){
  const buf=fs.readFileSync(path.join(dir,f));
  for(let o=0;o+OD.BID_REC<=buf.length;o+=OD.BID_REC){
    const r=OD.readBid(buf,o), sp=OD.split(r.seed); if(sp===2) continue;
    const name=sp===0?'train':'val', w=W[name];
    const nc=BF.feat({vis:r.vis,seat:r.seat,trumpRank:r.trumpRank,dealt:r.dealt,now:r.now,dealerKnown:r.dealerKnown,dealer:r.dealer,first:r.first,
      levels:r.levels,rebel:r.rebel,cur:r.cur,legal:r.legal,hints:r.hints},S,C,VER);
    maxNc=Math.max(maxNc,nc);
    w.bufs.S.push(Buffer.from(S)); w.bufs.C.push(Buffer.from(C.subarray(0,nc*CDV)));
    const mb=Buffer.alloc(20); mb.writeInt32LE(nc,0); mb.writeInt32LE(w.nc,4); mb.writeInt32LE(r.label+1,8); mb.writeInt32LE(r.flags,12); mb.writeInt32LE(Math.round(r.margin*4),16); w.bufs.M.push(mb);
    const wb=Buffer.alloc(4); wb.writeFloatLE(r.weight); w.bufs.W.push(wb);
    w.nc+=nc; w.n++;
    if(w.bufs.S.length>100000) flush(w,name);
  }
}
for(const name of ['train','val']) flush(W[name],name,true);
const L=BF.layout(VER);
fs.writeFileSync(path.join(out,'layout.json'),JSON.stringify({SD:BF.SD,CD:CDV,featVer:VER,sscale:Array.from(BF.SSCALE),cscale:Array.from(BF.mkCScale(VER)),n:{train:W.train.n,val:W.val.n},maxNc,sidx:L.sidx,cidx:L.cidx,off:BF.OFF}));
console.log('n',{train:W.train.n,val:W.val.n},'maxNc',maxNc,(Date.now()-t0)/1000,'s');
