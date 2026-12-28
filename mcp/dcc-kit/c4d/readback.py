# dcc-kit/c4d/readback.py - compare two scene states (e.g. "did my save really land?"). Read-only.
# PARAMS:
#   a           "active" (default) or a project path - the state you expect
#   b           project path to check against; omitted = the active document's own saved file on disk
#   include     what to compare (same names as inventory); default: tree,transform,visibility,tags,keys,materials
#   under / name   limit to part of the scene (same as inventory)
#   tol         numeric tolerance, default 0.0001
#   out         JSON path for the full diff report (optional)
#   max_diffs   cap on listed differences, default 300
# Result: ok=true when nothing differs; otherwise diffs [{path, field, a, b}] + added/removed object paths.

# kit:include _scan.py
import os

P = globals().get('PARAMS', {})
inc = kit_include(P, ['tree', 'transform', 'visibility', 'tags', 'keys', 'materials'])
P2 = dict(P); P2['include'] = sorted(inc - {'doc', 'takes'}) or ['tree']
tol = float(P.get('tol', 0.0001))
cap = int(P.get('max_diffs', 300))

docA, srcA = kit_load(P.get('a') or 'active')
bspec = P.get('b')
if not bspec:
    bspec = os.path.join(docA.GetDocumentPath() or '', docA.GetDocumentName() or '')
docB, srcB = kit_load(bspec)
A = kit_scan(docA, P2)
B = kit_scan(docB, P2)

diffs = []


def same(x, y):
    if isinstance(x, (int, float)) and isinstance(y, (int, float)) and not isinstance(x, bool) and not isinstance(y, bool):
        return abs(x - y) <= tol
    if isinstance(x, list) and isinstance(y, list):
        return len(x) == len(y) and all(same(i, j) for i, j in zip(x, y))
    if isinstance(x, dict) and isinstance(y, dict):
        return x.keys() == y.keys() and all(same(x[k], y[k]) for k in x)
    return x == y


def add(path, field, x, y):
    if len(diffs) < cap:
        diffs.append({'path': path, 'field': field, 'a': x, 'b': y})


oa = {o['path']: o for o in A.get('objects', [])}
ob = {o['path']: o for o in B.get('objects', [])}
removed = [p for p in oa if p not in ob]
added = [p for p in ob if p not in oa]
ndiff = 0
for p, ra in oa.items():
    rb = ob.get(p)
    if rb is None:
        continue
    for k in sorted(set(ra) | set(rb)):
        if k == 'path':
            continue
        if not same(ra.get(k), rb.get(k)):
            ndiff += 1
            add(p, k, ra.get(k), rb.get(k))
ma = [m['name'] + '|' + m['type'] for m in A.get('materials', [])]
mb = [m['name'] + '|' + m['type'] for m in B.get('materials', [])]
mat = {'only_a': sorted(set(ma) - set(mb)), 'only_b': sorted(set(mb) - set(ma))} if 'materials' in inc else None

ok = not removed and not added and ndiff == 0 and not (mat and (mat['only_a'] or mat['only_b']))
report = {'ok': ok, 'a': srcA, 'b': srcB, 'compared': sorted(inc), 'objects': [len(oa), len(ob)],
          'removed_in_b': removed[:cap], 'added_in_b': added[:cap], 'field_diffs': ndiff,
          'materials': mat, 'diffs': diffs}
out = kit_write(P.get('out'), report)
if out:
    report = {k: v for k, v in report.items() if k != 'diffs'}
    report['out'] = out
    report['first_diffs'] = diffs[:10]
kit_result(report)
