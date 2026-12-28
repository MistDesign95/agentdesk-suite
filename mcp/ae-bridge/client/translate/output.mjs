import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {inflateSync} from 'node:zlib';
import {Bridge,same} from './bridge.mjs';
import {sceneSpec} from './operations.mjs';
import {comps,unique,plan,differences,schema,preview} from './plan.mjs';
const join=path.join;
const save=(file,o)=>fs.writeFileSync(file,JSON.stringify(o,null,2)+'\n');
export async function hash(file) {
  const h=createHash('sha256');
  for await(const part of fs.createReadStream(file)) h.update(part);
  return h.digest('hex');
}
export async function embed(dir,file,assets) {
  const sha=await hash(file),ext=path.extname(file).toLowerCase();
  const to=join(dir,'assets',sha.slice(0,16)+ext);
  fs.mkdirSync(path.dirname(to),{recursive:true});
  if(!fs.existsSync(to)) fs.copyFileSync(file,to,fs.constants.COPYFILE_EXCL);
  assert.equal(await hash(to),sha,'素材复制不完整');
  assets.push({file,to,sha});
  return to;
}
function compareScene(m,s) {
  const cs=comps(m);
  const check=(a,b,field)=>assert(!differences({a},{a:b}).length,'新建结果不符 '+field+' '+JSON.stringify([a,b]).slice(0,200));
  assert.equal(cs.length,s.comps.length);
  for(const d of s.comps) {
    const c=unique(cs,d.name,'合成');
    check([c.width,c.height,c.layers],[d.width,d.height,d.layers.length],c.name);
    assert(Math.abs(1/c.frameDuration-d.fps)<0.001 && Math.round(c.duration/c.frameDuration)===d.frames,'帧率或时长不符');
    for(const [i,l] of d.layers.entries()) {
      const a=c.rows[i],tag=c.name+'/'+l.name;
      check(a.name,l.name,tag);
      check(a.parent,c.rows[l.parentIndex]?.id??null,tag+' parent');
      if(l.kind==='comp')check(a.source,unique(cs,s.comps[l.ref].name,'合成').id,tag);
      if(l.kind==='image')assert(same(m.items.find(f=>f.id===a.source).file,l.file),tag);
      if(l.kind==='text') {
        check(a.text.value,l.text,tag);
        for(const [k,v] of Object.entries(l.style))check(a.text[k],v,tag+' '+k);
      }
      for(const t of l.transforms)check(a.tracks[t.name]?.value,t.value,tag+' '+t.name);
      for(const k of ['zoom','intensity'])if(l[k]!==undefined)check(a.tracks[k]?.value,l[k],tag+' '+k);
      if(l.range)check(a.range,l.range,tag+' range');
      if(l.mask)check(a.tracks['mask/1/1']?.value,l.mask,tag+' mask');
      if(l.kind==='shape') {
        const tr=Object.values(a.tracks);
        check(tr.find(t=>t.match==='ADBE Vector Shape')?.value,l.path,tag+' path');
        check(tr.find(t=>t.match==='ADBE Vector Fill Color')?.value,[...l.color,1],tag+' fill');
      }
      for(const [ix,e] of l.effects.entries()){
        check(a.effects[ix]?.[0],e.match,tag+' effect');
        if(e.value!==undefined)check(a.tracks['fx/'+(ix+1)+'/1']?.value,e.value,tag+' slider');
      }
    }
  }
}
export async function produce(command,file,dir,{defer=false}={}) {
  const b=new Bridge(),audit=join(dir,'audit'),work=join(dir,'pending.aep'),out=join(dir,'result.aep');
  fs.mkdirSync(audit);const log={command,status:'pending',calls:b.calls,assets:[]};
  const report=join(audit,'report.json');save(report,log);
  console.log('输出目录',dir);
  try {
    const sha=await hash(file);log.inputHash=sha;
    let prior,ops=[];
    if(command==='create') {
      const input=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
      const scene=sceneSpec(input,path.dirname(file));
      save(join(audit,'scene.json'),input);
      for(const c of scene.comps)for(const l of c.layers)if(l.file) l.file=await embed(dir,l.file,log.assets);
      await b.open();
      assert(!b.guard.file&&!b.guard.dirty&&!b.guard.count&&!b.guard.renders,'创建需要空白工程');
      const made=await b.request('create',{scene,output:work});
      assert(made.file && same(made.file,work));b.owned=made.file;
      prior=await b.snapshot();compareScene(prior,scene);
      ops=plan(prior,{schema,comp:input.comp??scene.comps[0].name,edits:input.edits??[]},path.dirname(file));
      for(const x of ops)if(x.asset)x.asset=await embed(dir,x.asset,log.assets);
      log.changes=preview(ops);
      if(ops.length)await b.apply(ops);
    } else {
      assert(/\.aep$/i.test(file),'需要 AEP 文件');
      fs.copyFileSync(file,work,fs.constants.COPYFILE_EXCL);
      assert.equal(await hash(work),sha);
      const s=await b.open(work);log.dirtyOnOpen=s.dirty;
      prior=await b.snapshot();
      const links=[];
      for(const item of prior.items)if(item.kind==='footage') {
        assert(!item.proxy && !item.missing,'缺失素材或存在代理 '+item.name);
        if(!item.file)continue;
        assert(item.still || /\.(mov|mp4|mxf|avi|wav|aif|aiff|mp3|m4a)$/i.test(item.file),'暂不自动收集图片序列 '+item.name);
        assert(!/\.(psd|psb|ai|pdf|eps)$/i.test(item.file),'分层素材请保留工程原引用 '+item.name);
        const to=await embed(dir,item.file,log.assets);
        links.push({id:item.id,file:item.file,to});item.file=to;
      }
      if(links.length)await b.request('collect',{links,output:b.owned,atOpen:b.atOpen});
    }
    await b.close();
    const s=await b.open(work);assert(!s.dirty,'重开时副本发生变化');
    const after=await b.snapshot();await b.close();
    save(join(audit,'after.json'),after);
    log.differences=differences(prior,after,ops);
    assert(!log.differences.length,'重开后索引不符，请查看报告');
    assert.equal(await hash(file),sha,'输入文件发生变化');
    log.outputHash=await hash(work);log.comps=comps(after).length;
    if(defer) {
      log.status='verified';
      return {work,out,report,hash:log.outputHash};
    }
    assert(!fs.existsSync(out));fs.renameSync(work,out);log.status='passed';
    console.log('PASS',out,'索引差异 0');
  } catch(err) {
    log.error=err.message;log.status='failed';
    if(b.owned && !b.guard.dirty && b.calls.at(-1)?.ok)await b.close().catch(()=>{});
    throw err;
  } finally {save(report,log);}
}

// Decode AE's non-interlaced 8/16-bit PNG without external packages.
export function decode(bytes) {
  assert(bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')),'非 PNG 数据');
  const w=bytes.readUInt32BE(16),h=bytes.readUInt32BE(20),bits=bytes[24],channels=bytes[25]===6?4:bytes[25]===2?3:0;
  assert(w>0&&h>0&&w*h<=64000000&&channels&&[8,16].includes(bits)&&bytes[28]===0,'不支持此 PNG 格式或尺寸');
  let end=false;const parts=[];
  for(let i=8;i+12<=bytes.length;) {
    const n=bytes.readUInt32BE(i),kind=bytes.toString('ascii',i+4,i+8);
    assert(i+n+12<=bytes.length,'PNG 未写完');
    if(kind==='IDAT')parts.push(bytes.subarray(i+8,i+8+n));
    if(kind==='IEND'){end=true;break;}i+=n+12;
  }
  assert(end,'PNG 缺尾部');
  const bpp=channels*bits/8,stride=w*bpp+1;
  const raw=inflateSync(Buffer.concat(parts),{maxOutputLength:h*stride});
  assert(raw.length===h*stride,'PNG 像素数量错误');
  for(let y=0;y<h;y++){
    const idx=y*stride,filter=raw[idx];assert(filter<=4);
    if(!filter)continue;
    for(let x=1;x<stride;x++){
      const j=idx+x,a=x>bpp?raw[j-bpp]:0,b=y?raw[j-stride]:0,c=y&&x>bpp?raw[j-stride-bpp]:0;
      const p=a+b-c,da=Math.abs(p-a),db=Math.abs(p-b),dc=Math.abs(p-c);
      raw[j]+=filter===1?a:filter===2?b:filter===3?(a+b)>>1:(da<=db&&da<=dc?a:db<=dc?b:c);
    }
  }
  const rgba=Buffer.alloc(w*h*4);
  for(let i=0;i<w*h;i++){
    const j=i*bpp+Math.floor(i/w)+1;
    for(let k=0;k<4;k++)rgba[i*4+k]=k>=channels?255:bits===8?raw[j+k]:Math.round(raw.readUInt16BE(j+k*2)/257);
  }
  return {w,h,rgba,channels,bits};
}
export function metric(a,b,roi) {
  const {w,h,rgba}=a;
  if(b)assert(w===b.w && h===b.h,'对照画幅不一致');
  const [left,top,width,height]=roi??[0,0,w,h];
  assert([left,top,width,height].every(Number.isInteger)&&left>=0&&top>=0&&width>0&&height>0&&left+width<=w&&top+height<=h,'ROI 越界');
  let changed=0,max=0,total=0,transparent=0,visible=0;
  for(let y=top;y<top+height;y++)for(let x=left;x<left+width;x++){
    const i=(y*w+x)*4; let peak=0;
    if(rgba[i+3])visible++;else transparent++;
    if(b)for(let k=0;k<4;k++) {
      const d=Math.abs(rgba[i+k]-b.rgba[i+k]);peak=Math.max(d,peak);total+=d;
    }
    if(peak)changed++;max=Math.max(max,peak);
  }
  return {width,height,transparent,visible,...(b?{changed,max,mean:total/(4*width*height)}:{})};
}
function frames(raw,n) {
  if(raw==='all')return Array.from({length:n},(_,i)=>i);
  const nums=String(raw).split(',').flatMap(v=>{
    const match=/^(\d+)(?::(\d+))?$/.exec(v);assert(match,'帧用 0,12,24 或 0:24 或 all');
    const lo=+match[1],hi=+(match[2]??match[1]);
    assert(lo<=hi && hi<n,'帧号越界');
    return Array.from({length:hi-lo+1},(_,i)=>i+lo);
  });
  return [...new Set(nums)].sort((a,b)=>a-b);
}
export async function project(file,dir,o) {
  assert(o.comp && o.frames && o.layer && /\.aep$/i.test(file),'project 需要 .aep、--comp、--layer 和 --frames');
  const byName=s=>/^#\d+$/.test(s)?+s.slice(1):s;
  const point=o.point?.split(',').map(Number);
  if(point)assert([2,3].includes(point.length)&&point.every(Number.isFinite),'点坐标需要 x,y 或 x,y,z');
  const b=new Bridge(),work=join(dir,'projection-copy.aep'),sha=await hash(file);
  fs.copyFileSync(file,work,fs.constants.COPYFILE_EXCL);
  assert.equal(await hash(work),sha);
  await b.open(work);
  try {
    const m=await b.snapshot(),c=unique(comps(m),byName(o.comp),'合成'),l=unique(c.rows,byName(o.layer),'图层');
    assert(!['ADBE Light Layer','ADBE Camera Layer'].includes(l.kind),'请选择可投影的内容层');
    const numbers=frames(o.frames,Math.round(c.duration/c.frameDuration));
    const points=await b.request('project',{comp:c.id,layer:l.id,index:l.index,output:b.owned,atOpen:b.atOpen,point,numbers});
    b.owned=null;
    assert.equal(points.length,numbers.length);
    assert.equal(await hash(file),sha);
    const dest=join(dir,'points.json');
    save(dest,{source:file,sha,comp:c.name,layer:l.name,point:point??'anchorPoint',points});
    console.log('PASS',dest,points.length,'points');
  } finally {if(b.owned&&b.calls.at(-1)?.ok)await b.close();}
}
export function validateRender(model,o) {
  assert(o.comp && o.frames && (!o.identical || o.against),'需要 --comp 和 --frames，--identical 需 --against');
  if(o.against)assert(/\.aep$/i.test(o.against)&&fs.statSync(o.against).isFile(),'对照需要 .aep 文件');
  const c=unique(comps(model),/^#\d+$/.test(o.comp)?+o.comp.slice(1):o.comp,'合成');
  frames(o.frames,Math.round(c.duration/c.frameDuration));
  if(o.roi!==undefined) {
    const [x,y,w,h]=o.roi.split(',').map(Number);
    assert(/^\d+,\d+,\d+,\d+$/.test(o.roi)&&w>0&&h>0&&x+w<=c.width&&y+h<=c.height,'ROI 越界或格式错误');
  }
}
export async function render(file,dir,o) {
  assert(o.comp && o.frames && /\.aep$/i.test(file),'render 需要 .aep、--comp 和 --frames');
  const log={status:'pending',frames:[],source:file},report=join(dir,'report.json');
  const roi=o.roi?.split(',').map(Number);
  if(roi)assert(roi.length===4,'ROI 使用 x,y,w,h');
  const b=new Bridge();
  console.log('帧目录',dir);
  try {
    const sources=o.against?[path.resolve(o.against),file]:[file];
    for(const [ix,source] of sources.entries()){
      const ref=sources.length===2 && !ix;
      const s=await b.open(source);
      const items=[];for(let i=1;i<=s.count;i+=100)items.push(...await b.request('items',{start:i}));
      const c=unique(items.filter(i=>i.kind==='comp'),/^#\d+$/.test(o.comp)?+o.comp.slice(1):o.comp,'合成');
      const nums=frames(o.frames,Math.round(c.duration/c.frameDuration));
      if(ix)assert.deepEqual([c.frameDuration,c.duration,nums],[log.frameDuration,log.duration,log.numbers],'对照时间基线不同');
      Object.assign(log,{frameDuration:c.frameDuration,duration:c.duration,numbers:nums,comp:c.name,roi,against:o.against});
      const folder=join(dir,ref?'before':'frames');fs.mkdirSync(folder);
      for(const frame of nums){
        const name=String(frame).padStart(6,'0')+'.png',f=join(folder,name);
        await b.request('frame',{file:f,frame,output:b.owned,comp:c.id,atOpen:b.atOpen});
        for(let n=0;n<100;n++){
          try {
            if(fs.existsSync(f)&&fs.statSync(f).size>24) {
              const fd=fs.openSync(f,'r'),buf=Buffer.alloc(12);
              try {fs.readSync(fd,buf,0,12,fs.fstatSync(fd).size-12);} finally{fs.closeSync(fd);}
              if(buf.toString('ascii',4,8)==='IEND')break;
            }
          } catch(e) { if(!['EBUSY','EPERM','EACCES'].includes(e.code))throw e; }
          await new Promise(done=>setTimeout(done,50));
        }
        const a=decode(fs.readFileSync(f));
        assert(a.w===c.width&&a.h===c.height,'帧画幅异常');
        if(!ref){
          const other=ix?decode(fs.readFileSync(join(dir,'before',name))):undefined;
          const m=metric(a,other,roi);
          log.frames.push({frame,name,sha256:await hash(f),channels:a.channels,bits:a.bits,...m});
          if(o.identical)assert(other&&m.changed===0,'对照出现像素差异 '+frame);
        }
      }
      await b.close();
    }
    assert.equal(log.frames.length,log.numbers.length);
    log.status='passed';console.log('PASS',log.frames.length,'frames',report);
  } catch(err) {
    log.status='failed';log.error=err.message;
    if(b.owned&&!b.guard.dirty&&b.calls.at(-1)?.ok)await b.close().catch(()=>{});
    throw err;
  } finally {log.lastRequest=b.calls.at(-1);save(report,log);}
}
