# dcc-kit/c4d/inventory.py - read-only scene inventory -> JSON.   (runs inside C4D via run.py)
# PARAMS:
#   file        project path to read; omitted / "active" = the open document (active doc is never changed)
#   out         JSON path to write the full inventory (recommended; without it only scenes <=200 objects are returned inline)
#   include     list or "a,b": doc tree transform visibility tags materials takes keys params points | all
#               default: doc,tree,transform,visibility,tags,materials,takes
#   under       only objects whose path starts with this, e.g. "/Root/Hero"
#   name        only objects whose name contains this
#   max_points / max_keys / max_params   caps per object (2000 / 400 / 300)

# kit:include _scan.py

P = globals().get('PARAMS', {})
doc, src = kit_load(P.get('file'))
data = kit_scan(doc, P)
data['source'] = src
out = kit_write(P.get('out'), data)
summary = {'ok': True, 'source': src, 'out': out,
           'objects': len(data.get('objects', [])), 'materials': len(data.get('materials', [])),
           'takes': len(data.get('takes', [])), 'doc': data.get('doc')}
if not out and len(data.get('objects', [])) <= 200:
    summary['data'] = data
elif not out:
    summary['note'] = 'scene too big to return inline; pass out=<json path>'
kit_result(summary)
