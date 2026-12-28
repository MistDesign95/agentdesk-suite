import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {getSection} from './fm.mjs';
import {withLock,writeJSON,now} from './util.mjs';

export const goalFile=p=>path.join(p.hub,'结果锚点.json');
export function readGoals(p) {
  try {const d=JSON.parse(fs.readFileSync(goalFile(p),'utf8'));
    if(!Array.isArray(d.目标)||!d.关系||!d.审核) throw Error('结果锚点文件格式错误');
    return d;
  } catch(e){if(e.code!=='ENOENT')throw e;return {目标:[],关系:{},审核:{},记录:[]};}
}
export function changeGoals(p,fn) {
  return withLock(p.lock,()=>{const d=readGoals(p);const result=fn(d);writeJSON(goalFile(p),d);return result;});
}
const clean=(s,limit=2000)=>{if(typeof s!=='string'||!s.trim()||s.trim().length>limit)throw Error('请填写 1–'+limit+' 字');return s.trim();};
function checkRev(d,rev){if(d.目标.length!==rev)throw Error('目标已更新，请重读当前目标后再操作');}
export function goalContent(g) {
  return {结果:g?.结果||'',配图:g?.配图||[]};
}
function sameContent(a,b){return JSON.stringify(goalContent(a))===JSON.stringify(goalContent(b));}
export function lineOf(card) {
  return card?.type==='L'?card.id:card?.fields?.提交目标线??card?.fields?.线??'';
}
export function goalApplies(d,r,line='') {
  if(!r)return false;
  if(r.执行线!==undefined&&r.执行线!==line)return false;
  const old=d.目标[r.修订-1],current=d.目标.at(-1);
  if(!old||!current)return false;

  return d.目标.slice(r.修订).every(g=>sameContent(old,g)&&sameContent(old.执行线目标?.[line],g.执行线目标?.[line]));
}
export function setGoal(d,{rev,text,why,by='用户',quote='',pictures,line='',lineName=''}) {
  checkRev(d,rev);
  const old=d.目标.at(-1);
  if(line&&(!old||!/^L\d+$/i.test(line)||!lineName))throw Error('先确认总目标，再选择本项目的执行线');
  const before=line?old?.执行线目标?.[line]:old;
  const value=String(text??before?.结果??'').trim();
  const images=pictures??before?.配图??[];
  if(value.length>2000||(!value&&!images.length))throw Error('请填写目标文字或添加参考图，文字最多 2000 字');
  const reason=rev?clean(why):'首次确认';
  if(before&&sameContent(before,{结果:value,配图:images}))throw Error('新目标与当前目标相同');
  const lines={...old?.执行线目标};
  if(line)lines[line]={名称:lineName,结果:value,配图:images};
  const row={修订:rev+1,...(line?goalContent(old):{结果:value,配图:images}),执行线目标:lines,变更范围:line||'总目标',原因:reason,时间:now(),确认人:'用户',记录人:by,...(quote?{原话:quote}:{})};
  d.目标.push(row);return row;
}
const relations=['细化结果','纠正偏离','可能变更'];
export function subject(c) {
  if(!c||!['R','W'].includes(c.type)) throw Error('请选择需求或工作包');
  const text=[c.fields.标题,...[].concat(c.fields.范围||[]),...['说明','要做','完成标准','不许碰'].map(k=>getSection(c.body,k))].filter(Boolean).join('\n');
  return {卡:c.id,要求:text,指纹:crypto.createHash('sha256').update(text).digest('hex')};
}
export function classify(d,c,{rev,relation,reason,by,request=''}) {
  checkRev(d,rev);if(!rev||!relations.includes(relation)||!by)throw Error('须先确认目标，并选择细化结果、纠正偏离或可能变更');
  const target=subject(c),old=d.关系[c.id];
  if(old?.指纹===target.指纹&&goalApplies(d,old,lineOf(c))&&['待用户确认','搁置'].includes(old.状态))throw Error('这项需求正在等用户决定');
  const row={...target,执行线:lineOf(c),...(request?{请求:clean(request,4000)}:{}),修订:rev,关系:relation,依据:clean(reason),状态:relation==='可能变更'?'待用户确认':'已对齐',时间:now(),by};
  d.关系[c.id]=row;d.记录.push(row);return row;
}
export function resolveChange(d,c,{rev,fingerprint,decision,text,why,line='',lineName='',pictures,by='用户',quote=''}) {
  checkRev(d,rev);const item=d.关系[c.id];
  if(!item||item.状态!=='待用户确认'||item.指纹!==fingerprint||subject(c).指纹!==fingerprint||!goalApplies(d,item,lineOf(c)))throw Error('要求或目标已更新，请重新比较');
  if(!['改变目标','沿用目标','搁置要求'].includes(decision))throw Error('请选择目标决定');
  const reason=clean(why);
  if(decision==='改变目标')setGoal(d,{rev,text,why:reason,line,lineName,pictures,by,quote});
  const row={...item,修订:d.目标.length,关系:decision,依据:reason,状态:decision==='搁置要求'?'搁置':'已对齐',执行线:lineOf(c),时间:now(),by,...(quote?{原话:quote}:{})};
  d.关系[c.id]=row;d.记录.push(row);return row;
}
export function relationState(d,c) {
  const r=d.关系[c.id];
  return goalApplies(d,r,lineOf(c))&&r.指纹===subject(c).指纹?r.状态:'待中台比对';
}
export function guardAlignment(p,w,cards) {
  const d=readGoals(p);if(!d.目标.length)return;
  const scope=new Set([w.id,...[].concat(w.fields.范围||[])]);
  for(const c of [w,...cards.filter(c=>c.type==='R'&&scope.has(c.id))]){
    const status=relationState(d,c);if(status==='已对齐')continue;
    throw Error(c.id+' '+status+'。'+(status==='待中台比对'?'先用 hub anchor align 点明与当前目标的关系及依据。':status==='搁置'?'用户已搁置这项要求。':'目标是否发生了变化？请用户在项目的结果锚点处确认。'));
  }
}
export const reviewKey=(id,rev)=>id+'@r'+rev;
export function goalLines(p,version) {
  const d=readGoals(p),g=d.目标.at(-1);if(!g)return ['项目结果锚点：待用户确认。'];
  const lines=['我们要做到的结果（r'+g.修订+'，用户确认）：'+(g.结果||'见参考图')];
  const picLines=items=>(items||[]).map((x,i)=>'  图'+(i+1)+' '+x.路径+(x.图注?' · '+x.图注:''));
  lines.push(...picLines(g.配图));
  const scope=lineOf(version);
  for(const [id,item] of Object.entries(g.执行线目标||{}))if(!version||scope===id)lines.push('执行线目标 '+id+' '+item.名称+'：'+item.结果,...picLines(item.配图));
  if(scope&&/^L\d+$/.test(scope)&&!g.执行线目标?.[scope])lines.push(scope+' 执行线目标待用户确认。');
  for(const r of Object.values(d.关系).filter(r=>goalApplies(d,r,r.执行线||'')&&r.状态==='待用户确认'))lines.push(r.卡+'「'+(r.请求||r.要求).slice(0,140)+'」目标是否发生了变化？'+r.依据);
  const recent=Object.values(d.审核).filter(r=>r.修订===g.修订&&r.状态==='已审').sort((a,b)=>b.版本.localeCompare(a.版本))[0];
  if(!version&&recent)lines.push('最近一次防偏移审核 · '+recent.版本+' · '+recent.结论+'。距最终结果：'+recent.差距);
  if(version&&['W','R'].includes(version.type)){
    const state=relationState(d,version);
    lines.push(version.id+' 与目标的关系：'+state+(state==='已对齐'?' · '+d.关系[version.id].依据:'。先核对当前要求，再推进受影响的工作。'));
  }
  if(version?.type==='V'){const rev=Number(version.fields.提交目标版)||0,result=d.审核[reviewKey(version.id,rev||1)];lines.push('防偏移审核：'+(rev?'提交时 r'+rev+' · '+(result?.结论||result?.状态||'排队中'):version.fields.提交目标版==='0'?'提交时无目标，按首个已确认目标补审 · '+(result?.结论||result?.状态||'排队中'):'历史版本可按当前目标补审'));}
  if(version?.type==='V'){const result=d.审核[reviewKey(version.id,Number(version.fields.提交目标版)||1)];if(result?.依据)lines.push('依据：'+result.依据+'；距最终结果：'+result.差距);}
  if(version?.type==='V'){
    const r=d.审核[reviewKey(version.id,Number(version.fields.提交目标版)||1)];
    if(r?.执行线结论)lines.push(r.执行线+' 防偏移审核：'+r.执行线结论+'。'+r.执行线依据+'。距本线结果：'+r.执行线差距);
  }
  return lines;
}
