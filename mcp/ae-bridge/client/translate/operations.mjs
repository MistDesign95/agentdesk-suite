import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';

export const has=(o,k)=>Object.hasOwn(o,k);
export function only(obj,keys) {
  assert(obj && typeof obj==='object' && !Array.isArray(obj),'需要对象');
  for(const k of Object.keys(obj)) assert(keys.split(' ').includes(k),'未知字段 '+k);
}
const num=n=>{assert(Number.isFinite(n),'需要有限数字');return n;};
function str(x) {assert(typeof x==='string' && x.length>0 && x.length<65536 && !x.includes('\0'),'需要非空文本');return x;}
function vec(v,d) {
  if(d===1)return num(v);
  assert(Array.isArray(v) && v.length===d,'需要 '+d+' 个分量');return v.map(num);
}
function rgb(a){assert(vec(a,3).every(n=>n>=0 && n<=1),'RGB 范围 0 至 1');return a;}
function range(v,N) {
  assert(Array.isArray(v) && v.length===2 && v.every(Number.isInteger) && v[0]>=0 && v[1]>v[0] && v[1]<=N,'入出点越界或倒序');
  return v;
}
export function art(file,dir){
  const s=path.resolve(dir,str(file));
  assert(/\.(?:png|jpg|jpeg|bmp|tif|tiff)$/i.test(s) && fs.statSync(s).isFile(),'需要本地静态图片 '+s);
  return s;
}
export function shape(s) {
  only(s,'vertices inTangents outTangents closed');
  const vs=s.vertices;
  assert(Array.isArray(vs) && vs.length>=2 && vs.length<=2000,'路径顶点数量异常');
  const points=x=>{assert(x.length===vs.length,'手柄数量错误');return x.map(a=>vec(a,2));};
  const none=vs.map(()=>[0,0]);
  assert(!has(s,'closed') || typeof s.closed==='boolean','closed 必须是布尔值');
  return {vertices:points(vs),inTangents:points(s.inTangents??none),outTangents:points(s.outTangents??none),closed:s.closed??true};
}
function style(s,includeValue=true){
  only(s,includeValue?'value size fill font':'size fill font');
  const out={};
  if(has(s,'value')) out.value=str(s.value).replace(/\r?\n/g,'\r');
  if(has(s,'size')) {assert(num(s.size)>0 && s.size<=1296,'字号错误');out.size=s.size;}
  if(has(s,'fill')) out.fill=rgb(s.fill);
  if(has(s,'font')) out.font=str(s.font);
  return out;
}
const names={position:'ADBE Position',scale:'ADBE Scale',anchor:'ADBE Anchor Point',opacity:'ADBE Opacity',rotation:'ADBE Rotate Z',
  rotationX:'ADBE Rotate X',rotationY:'ADBE Rotate Y',orientation:'ADBE Orientation',pointOfInterest:'ADBE Anchor Point'};
export function acyclic(nodes,edges) {
  const active=new Set(),done=new Set();
  function visit(n) {
    assert(!active.has(n),'检测到循环依赖 '+n);
    if(done.has(n))return;
    active.add(n);
    for(const dep of edges(n)) visit(dep);
    active.delete(n);done.add(n);
  }
  nodes.forEach(visit);
}
export function sceneSpec(doc,dir) {
  only(doc,'comps edits comp');
  assert(Array.isArray(doc.comps)&&doc.comps.length,'至少一个合成');
  const list=doc.comps.map(c=>str(c.name));
  assert.equal(new Set(list).size,list.length,'合成名重复');
  const pixel=n=>{assert(Number.isInteger(n)&&n>=4&&n<=30000,'尺寸不合法');return n;};
  const comps=doc.comps.map(c=>{
    only(c,'name width height fps frames layers');
    const {name,width,height,fps,frames}=c;
    pixel(width);pixel(height);
    assert(num(fps)>=1 && fps<=99 && Number.isInteger(frames)&& frames>=1 && frames/fps<=10800,'帧率或时长错误');
    const labels=c.layers.map(l=>str(l.name));
    const layers=c.layers.map(l=>{
      only(l,'name kind file source width height text style color path mask zoom intensity effects threeD parent transform range');
      const o={name:l.name,kind:l.kind,effects:[],transforms:[]};
      assert(['comp','image','text','shape','solid','null','camera','light'].includes(l.kind),'未知图层种类');
      for(const [k,kinds] of Object.entries({file:['image'],source:['comp'],width:['solid'],height:['solid'],text:['text'],style:['text'],
        color:['solid','shape'],path:['shape'],zoom:['camera'],intensity:['light']})) {
        assert(!has(l,k)||kinds.includes(l.kind),l.kind+' 不支持 '+k);
      }
      const optical=['camera','light'].includes(l.kind);
      if(has(l,'threeD')) {assert(!optical && typeof l.threeD==='boolean','threeD 值错误');o.threeD=l.threeD;}
      if(l.kind==='comp') {o.ref=list.indexOf(l.source);assert(o.ref>=0,'合成引用不存在');}
      if(l.kind==='image') o.file=art(l.file,dir);
      if(l.kind==='text') {o.text=str(l.text).replace(/\r?\n/g,'\r');o.style=style(l.style??{},false);}
      if(l.kind==='shape') o.path=shape(l.path);
      if(l.kind==='solid') {o.width=pixel(l.width??width);o.height=pixel(l.height??height);}
      if(['solid','shape'].includes(l.kind)) o.color=rgb(l.color);
      if(has(l,'mask')) {assert(!optical);o.mask=shape(l.mask);}
      if(has(l,'zoom')) {o.zoom=num(l.zoom);assert(o.zoom>0);}
      if(has(l,'intensity')) o.intensity=num(l.intensity);
      if(has(l,'range')) o.range=range(l.range,frames);
      if(has(l,'parent')) {
        o.parentIndex=labels.indexOf(l.parent);
        assert(o.parentIndex>=0 && labels.lastIndexOf(l.parent)===o.parentIndex,'父层缺失或重名');
      }
      if(has(l,'transform')) only(l.transform,Object.keys(names).join(' '));
      for(const [k,v] of Object.entries(l.transform??{})) {
        const d=optical||o.threeD?3:2;
        if(optical)assert(!['anchor','scale','opacity'].includes(k),'相机灯光不支持该变换');
        if(k==='pointOfInterest') assert(optical,'只有相机和灯光有目标点');
        if(['orientation','rotationX','rotationY'].includes(k))assert(d===3,'需要三维层');
        const dim=['scale','anchor','position','orientation','pointOfInterest'].includes(k)?d:1;
        o.transforms.push({name:k,match:names[k],value:vec(v,dim)});
      }
      for(const e of l.effects??[]) {
        only(e,'match name value');str(e.match);
        assert(!optical && !e.match.startsWith('ADBE FreePin') && (e.match.startsWith('ADBE ')||e.match==='OLM OLM Blur'),'效果未验证或不能新建此绑定');
        const cfg={match:e.match};
        if(has(e,'name'))cfg.name=str(e.name);
        if(has(e,'value')) {assert(e.match==='ADBE Slider Control','仅滑块支持创建时赋值');cfg.value=num(e.value);}
        o.effects.push(cfg);
      }
      return o;
    });
    acyclic(layers,l=>has(l,'parentIndex')?[layers[l.parentIndex]]:[]);
    return {name,width,height,frames,fps,layers};
  });
  acyclic(comps,c=>c.layers.filter(l=>l.kind==='comp').map(l=>comps[l.ref]));
  return {comps};
}
export function onLayer(m,c,l,e,dir,unique) {
  const out={comp:c.id,compName:c.name,layer:l.id,layerName:l.name,index:l.index};
  const top='comp layer pattern ';
  const n=Math.round(c.duration/c.frameDuration);
  const special=['range','text','sourceComp','file'].filter(k=>has(e,k));
  if(special.length) {
    const k=special[0];only(e,top+k);
    assert(!l.locked,'图层已锁定');
    if(k==='range') return {...out,mode:k,track:'@range',prior:l.range,after:range(e.range,n)};
    if(k==='text') {
      assert(l.text?.uniform && !l.text.expr && !l.text.keys && !l.text.active,'只开放单一样式的静态文字');
      const after=style(e.text);assert(Object.keys(after).length,'空文字修改');
      return {...out,mode:'text',track:'@text',prior:l.text,after};
    }
    const orig=m.items.find(i=>i.id===l.source);
    assert(orig && !l.isNull && !orig.proxy && !orig.missing && !l.effects.some(r=>r[0].startsWith('ADBE FreePin')),'不可替换此来源');
    const uses=m.items.flatMap(i=>(i.rows||[]).filter(r=>r.source===orig.id).map(r=>[i.id,r.id]));
    if(k==='file') {
      assert(orig.kind==='footage' && orig.still,'图片替换只支持静帧');
      const asset=art(e.file,dir);
      return {...out,mode:'source',track:'@source',uses,prior:l.source,after:asset,asset};
    }
    const dest=unique(m.items.filter(i=>i.kind==='comp'),e.sourceComp,'合成');
    assert(orig.kind==='comp' && dest.width===orig.width && dest.height===orig.height && dest.aspect===orig.aspect &&
      Math.abs(dest.duration-orig.duration)<1e-6 && Math.abs(dest.frameDuration-orig.frameDuration)<1e-7,'预合成规格不同');
    return {...out,mode:'source',track:'@source',uses,prior:l.source,after:dest.id};
  }
  const t=has(l.tracks,e.track)?l.tracks[e.track]:null;
  if(!t)return;
  const common={...out,track:e.track,match:t.match,path:t.path};
  if(has(e,'expression')) {
    only(e,top+'track expression');
    assert(!l.locked && !t.shape && !t.pluginVersion && !t.plugin?.startsWith('ADBE FreePin') && (!t.block || t.block==='expression'),'表达式目标受保护');
    assert(typeof e.expression==='string' && e.expression.length<=32768,'表达式需为文本');
    return {...common,mode:'expression',prior:t.expr,after:e.expression.replace(/\r?\n/g,'\r')};
  }
  if(has(e,'path')) {
    only(e,top+'track path');assert(!l.locked && t.shape && !t.block && !t.count && !t.expr,'只支持静态普通路径');
    return {...common,mode:'path',prior:t.value,after:shape(e.path)};
  }
  if(has(e,'shift') || has(e,'curve') || (has(e,'gain') && t.keys?.some(k=>k.ease) && m.format===2 && !has(e,'keys'))) {
    only(e,top+'track shift frames curve gain pivot offset');
    assert(!l.locked && !t.block && !t.expr && t.keys?.length,'只支持未保护的已动画轨道');
    const keys=structuredClone(t.keys),gain=has(e,'gain')?num(e.gain):1;
    assert(!t.spatial || (gain===1&&!has(e,'curve')),'空间曲线仅支持整体移键或偏移');
    const interval=e.frames??[-Infinity,Infinity];
    if(has(e,'frames')) assert(Array.isArray(interval)&&interval.length===2&&interval.every(Number.isInteger)&&interval[1]>=interval[0]&&!t.spatial,'选区帧错误或空间轨道不可局部移动');
    assert(!has(e,'shift')||Number.isInteger(e.shift),'移动需为整数帧');
    const vecArg=(k,def)=>has(e,k)?[vec(e[k],t.dim)].flat():Array(t.dim).fill(def);
    const pivot=vecArg('pivot',e.track==='scale'?100:0),offset=vecArg('offset',0);
    if(e.track.startsWith('position') && gain!==1)assert(has(e,'pivot'),'位置调幅请指明 pivot');
    let matched=0,last=-Infinity;
    for(const k of keys) {
      if(k.frame>=interval[0]-1e-6&&k.frame<=interval[1]+1e-6) {
        matched++;k.frame+=e.shift??0;
        assert(k.frame>=-1e-6 && k.frame<=n+1e-6,'移动后越界');
        const a=[k.value].flat().map((v,i)=>num((v-pivot[i])*gain+pivot[i]+offset[i]));
        k.value=t.dim===1?a[0]:a;
        if(k.ease) for(const end of k.ease)for(const pair of end)pair[0]*=gain;
        if(has(e,'curve')) {
          assert(Array.isArray(e.curve) && e.curve.length===2,'curve 需要两组速度和影响');
          k.type=['bezier','bezier'];k.auto=false;k.cont=false;
          k.ease=e.curve.map(pair=>{
            vec(pair,2);assert(pair[1]>=0.1 && pair[1]<=100,'影响范围 0.1–100');
            return Array.from({length:e.track==='scale'?3:t.dim},()=>pair.slice());
          });
        }
      }
      assert(k.frame>last+1e-5,'移键发生碰撞或交叉');last=k.frame;
    }
    assert(matched,'选区没有键');
    return {...common,mode:'curve',full:keys,prior:t.keys.map(k=>[k.frame,k.value]),after:keys.map(k=>[k.frame,k.value])};
  }
}
export function checkTargets(m,ops) {
  const cs=m.items.filter(c=>c.kind==='comp'),byID=new Map(cs.map(c=>[c.id,c]));
  const links=new Map();
  for(const x of ops) {
    if(x.mode==='source') links.set(x.layer,x.after);
    if(['text','path','source','range','expression'].includes(x.mode))continue;
    const t=byID.get(x.comp).rows.find(l=>l.id===x.layer).tracks[x.track];
    const bounds=t.color?[0,1]:x.track==='opacity'?[0,100]:[t.min??-Infinity,t.max??Infinity];
    const values=(x.full || x.replace || t.count)?x.after.map(k=>k[1]):[x.after];
    for(const v of values.flat()) assert(Number.isFinite(v) && v>=bounds[0] && v<=bounds[1],x.track+' 数值越界');
  }
  acyclic(cs,c=>c.rows.map(l=>byID.get(links.get(l.id)??l.source)).filter(Boolean));
}
