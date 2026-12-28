import assert from 'node:assert/strict';

// Aliases are exact AE matchNames within one property family. No fuzzy search.
// Unknown parameters remain addressable by matchName, full label or the old key.
const aliases = new Map(Object.entries({
  'shape.path':'ADBE Vector Shape',
  'shape.fillColor':'ADBE Vector Fill Color',
  'shape.fillOpacity':'ADBE Vector Fill Opacity',
  'shape.strokeColor':'ADBE Vector Stroke Color',
  'shape.strokeWidth':'ADBE Vector Stroke Width',
  'shape.strokeOpacity':'ADBE Vector Stroke Opacity',
  'mask.path':'ADBE Mask Shape',
  'mask.opacity':'ADBE Mask Opacity',
  'mask.feather':'ADBE Mask Feather',
  'mask.expansion':'ADBE Mask Offset',
  'fx.slider':'ADBE Slider Control-0001',
  'fx.angle':'ADBE Angle Control-0001',
  'fx.color':'ADBE Color Control-0001',
  'fx.checkbox':'ADBE Checkbox Control-0001',
  'fx.point':'ADBE Point Control-0001',
  'fx.point3D':'ADBE Point3D Control-0001'
}));
const names = new Map([...aliases].map(([alias,match])=>[match,alias]));
function aliasFor(key,t) {
  const alias=names.get(t.match);
  return alias && key.startsWith(alias.split('.')[0]+'/') ? alias : undefined;
}
function parent(t) {
  // A flattened label with embedded separators cannot reliably identify its parent.
  const parts=t.label?.split(' / ');
  if(parts?.length>=2 && parts.length===t.path?.length-1) return parts.slice(0,-1).join(' / ');
}
function choices(key,t) {
  const out=[],alias=aliasFor(key,t);
  if(alias) {
    out.push(alias);
    const group=parent(t);
    if(group)out.push(alias+'@'+group);
  }
  if(t.match)out.push('match:'+t.match);
  if(t.label)out.push('label:'+t.label);
  return out;
}
function index(layer) {
  const table=new Map();
  if(!layer.partial)for(const [key,t] of Object.entries(layer.tracks)) {
    for(const choice of choices(key,t)) {
      if(!table.has(choice))table.set(choice,[]);
      table.get(choice).push(key);
    }
  }
  return table;
}
export function suggested(layer) {
  const table=index(layer),out=new Map();
  for(const [key,t] of Object.entries(layer.tracks)) {
    if(!t.path)continue;
    const best=choices(key,t).find(s=>table.get(s)?.length===1);
    if(best)out.set(key,best);
  }
  return out;
}
export function resolveTrack(layer,selector) {
  assert(typeof selector==='string' && selector.length,'需要非空 track');
  if(Object.hasOwn(layer.tracks,selector))return selector;
  assert(!layer.partial,'图层 '+layer.name+' 索引不完整，请核对后用原始轨道键');
  const keys=index(layer).get(selector)??[];
  const desc=k=>k+' ('+(layer.tracks[k].label||layer.tracks[k].match||'')+')';
  assert(keys.length===1,keys.length
    ?layer.name+' 轨道重名 '+selector+'，请指定 '+keys.slice(0,8).map(desc).join(', ')
    :layer.name+' 无此轨道 '+selector+'，请用 show 查看可用轨道');
  return keys[0];
}
