import path from 'node:path';
import { auditRoot, scopes, coordinatorDir, readStrict, entries, batches } from './selfcheck-store.mjs';
import { parseTime } from './util.mjs';

export function scopeLinks(scope) {
  const links=new Map(), dir=coordinatorDir(scope);
  function add(id,role,ref,status,time,parent='',fixed=false) {
    if(!id) return;
    const task={类型:scope,角色:role,身份:[role],关联:ref,工作包:'',父会话:parent,常驻:fixed,状态:status,完成:['已交回','已给建议','已调教','二审驳回','已过期'].includes(status),
      时间:typeof time==='number'?time:parseTime(time),结论:[status],说明:role,依据:ref};
    links.set(id,[...(links.get(id)||[]),task]);
  }
  const s=readStrict(path.join(dir,'会话.json'),{});
  add(s.会话,s.身份,scope,s.状态,s.更新,'',true);
  for(const f of entries(dir,/^T[\w-]+\.json$/)){
    const j=readStrict(path.join(dir,f));add(j.子会话,j.子角色,j.关联||j.id,j.状态,j.结束||j.开始,j.父会话);
  }
  if(scope==='台账自检') for(const f of entries(auditRoot(),/^A\d+\.json$/)){
    const a=readStrict(path.join(auditRoot(),f));add(a.会话,a.审核人||'台账流程自检员',a.id,'已交回',a.时间,a.调度会话);
  }
  for(const b of batches(scope)) {
    const role=scope==='台账自检'?'台账更新建议员':scope+'二审员';
    add(b.二审失败记录?.会话,role,b.id,'未完成',b.更新);
    add(b.Codex会话,role,b.id,b.状态,b.更新);
  }
  return links;
}
const roles={台账自检:'台账自检',周期审核调度:'台账自检',台账更新建议员:'台账自检',专家自检审理员:'专家自检',专家自检调度员:'专家自检',专家自检二审员:'专家自检',调配专家审理员:'调配专家',调配专家调度员:'调配专家',调配专家二审员:'调配专家'};
export function membership(sessions) {
  const map=new Map();
  for(const scope of scopes) for(const id of scopeLinks(scope).keys())map.set(id,scope);
  for(const s of sessions) if(!map.has(s.id)&&roles[s.角色])map.set(s.id,roles[s.角色]);
  let added;
  do {added=false;for(const s of sessions)if(!map.has(s.id)&&map.has(s.父)){map.set(s.id,map.get(s.父));added=true;}}while(added);
  return map;
}
