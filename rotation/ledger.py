"""Local adoption and retirement checks. Standard library only."""
from __future__ import annotations
import argparse, contextlib, datetime as dt, hashlib, json, os, re, sys, uuid
from pathlib import Path
sys.dont_write_bytecode = True
from skill_checks import LIMITS, check_skill, js_length, metadata
def sha(path): return hashlib.sha256(Path(path).read_bytes()).hexdigest()
def read(path): return json.loads(Path(path).read_text(encoding='utf-8-sig'))
def dump(value): return json.dumps(value, ensure_ascii=False, indent=2)+'\n'
def now(): return dt.datetime.now(dt.timezone.utc).isoformat()
def all_entries(db): return [(m,e) for m in db['modules'] for e in m['entries']]
def scopekey(scope): return tuple(scope[k] for k in ('channel','version','renderer'))
def events(ledger, name):
    p=ledger/(name+'.jsonl')
    return [json.loads(l) for l in p.read_text(encoding='utf-8').splitlines() if l.strip()] if p.exists() else []

@contextlib.contextmanager
def lock(ledger):
    path=ledger/'.maintenance.lock'
    fd=os.open(str(path), os.O_CREAT|os.O_EXCL|os.O_WRONLY)
    try:
        os.write(fd, str(os.getpid()).encode()); os.close(fd); yield
    finally: path.unlink()

def append(ledger, name, event):
    with (ledger/(name+'.jsonl')).open('a',encoding='utf-8',newline='\n') as f:
        f.write(json.dumps(event,ensure_ascii=False)+'\n')
        f.flush(); os.fsync(f.fileno())

def record_usage(ledger, skill, project, result, evidence, entry_id=None, skill_path=None, legacy_ledger=None, *, agent):
    if not (all(isinstance(v,str) and v.strip() for v in (skill,project,result,evidence))): raise ValueError('nonempty usage fields required')
    if any('\n' in v or '\r' in v for v in (skill,project)): raise ValueError('single-line identifiers required')
    agent=agent.strip().lower()
    if not (re.fullmatch(r'[a-z][a-z0-9_-]*', agent)): raise ValueError('agent must be a name like reviewer')
    event=dict(schema=1,event_id=uuid.uuid4().hex,time=now(),agent=agent,id=entry_id,skill=skill,
               project=project.strip(),result=result.strip(),evidence=evidence.strip())
    if skill_path:
        path=Path(skill_path).resolve(); event.update(skill_sha256=sha(path/'SKILL.md'))
    ledger.mkdir(parents=True,exist_ok=True)
    with lock(ledger):
        existing=events(ledger,'usage')
        if legacy_ledger and legacy_ledger.resolve()!=ledger.resolve():
            existing+=events(legacy_ledger,'usage')
        if any(x.get('agent','local')==agent and x.get('id')==entry_id and x.get('skill',skill)==skill and
                       all(x.get(k)==event[k] for k in ('project','result','evidence')) for x in existing): raise ValueError('duplicate usage')
        append(ledger,'usage',event)
    return event

def review(db, ledger, usage_ledger=None):
    uses=events(ledger,'usage')
    if usage_ledger and usage_ledger.resolve()!=ledger.resolve(): uses+=events(usage_ledger,'usage')
    completed=events(ledger,'projects'); retired={scopekey(s['scope']) for s in db['retired_scopes']}
    out=[]
    for m,e in all_entries(db):
        eligible=[p for p in completed if m['name'] in p['skills'] and p['time']>=e.get('introduced_at',db['introduced_at'])]
        recent=eligible[-3:]
        used={u['project'] for u in uses if u.get('id')==e['id'] and u.get('skill',m['name'])==m['name']}
        unused=len(recent)==3 and not any(p['project'] in used for p in recent)
        obsolete=scopekey(e['scope']) in retired
        out.append({'id':e['id'],'status':e['status'],'projects_observed':len(recent),'unused_in_last_3':unused,
                    'scope_retired':obsolete,'archive_candidate':e['status']=='active' and unused and obsolete,
                    'reason':'可评估归档' if unused and obsolete else '证据不足或适用版本仍在使用'})
    return out
