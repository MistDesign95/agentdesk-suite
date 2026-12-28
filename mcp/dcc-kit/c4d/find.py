# dcc-kit/c4d/find.py - find objects / tags / materials / layers / takes by name. Read-only.  (runs inside C4D via run.py)
# PARAMS:
#   q        what to look for. Ignores case, spaces, full/half width and separators (_ - . |); several words = all must appear
#   regex    true: treat q as a regular expression instead
#   file     project path to search; omitted / "active" = the open document (never changed)
#   kinds    list or "a,b": object tag material layer take   (default all)
#   max      cap on results, default 200

# kit:include _scan.py
import re, unicodedata

P = globals().get('PARAMS', {})
q = str(P.get('q') or '')
if not q:
    raise RuntimeError('q is required: the name to look for')
cap = int(P.get('max', 200))
kinds = P.get('kinds') or ['object', 'tag', 'material', 'layer', 'take']
if isinstance(kinds, str):
    kinds = [s.strip() for s in kinds.split(',') if s.strip()]


def norm(s):
    s = unicodedata.normalize('NFKC', str(s or '')).lower()
    return re.sub(r'[\s_\-\u00b7\u30fb|.\u3002,\uff0c\u3001:\uff1a/\\]+', '', s)


if P.get('regex'):
    rx = re.compile(q, re.I)
    test = lambda s: bool(rx.search(str(s or '')))
else:
    words = [norm(w) for w in q.split() if norm(w)]
    test = lambda s: all(w in norm(s) for w in words)

doc, src = kit_load(P.get('file'))
hits = []


def add(h):
    if len(hits) < cap:
        hits.append(h)


def walk(o, pre):
    seen = {}
    while o:
        nm = o.GetName()
        seen[nm] = seen.get(nm, 0) + 1
        path = pre + '/' + nm + ('#%d' % seen[nm] if seen[nm] > 1 else '')
        yield o, path
        for x in walk(o.GetDown(), path):
            yield x
        o = o.GetNext()


nobj = 0
for o, path in walk(doc.GetFirstObject(), ''):
    nobj += 1
    if 'object' in kinds and test(o.GetName()):
        lay = o.GetLayerObject(doc)
        add({'kind': 'object', 'path': path, 'type': o.GetTypeName(), 'layer': lay.GetName() if lay else None,
             'editor': o[c4d.ID_BASEOBJECT_VISIBILITY_EDITOR], 'render': o[c4d.ID_BASEOBJECT_VISIBILITY_RENDER]})
    if 'tag' in kinds:
        for t in o.GetTags():
            mat = None
            if t.CheckType(c4d.Ttexture) and t[c4d.TEXTURETAG_MATERIAL]:
                mat = t[c4d.TEXTURETAG_MATERIAL].GetName()
            if test(t.GetName()) or (mat and 'material' in kinds and test(mat)):
                add({'kind': 'tag', 'path': path, 'tag': t.GetName(), 'type': t.GetTypeName(), 'material': mat})
if 'material' in kinds:
    m = doc.GetFirstMaterial()
    while m:
        if test(m.GetName()):
            add({'kind': 'material', 'name': m.GetName(), 'type': m.GetTypeName()})
        m = m.GetNext()
if 'layer' in kinds:
    root = doc.GetLayerObjectRoot()
    def lw(l, pre):
        while l:
            p = pre + '/' + l.GetName()
            if test(l.GetName()):
                add({'kind': 'layer', 'path': p})
            lw(l.GetDown(), p)
            l = l.GetNext()
    lw(root.GetDown() if root else None, '')
if 'take' in kinds:
    td = doc.GetTakeData()
    def tw(t, pre):
        while t:
            p = pre + '/' + t.GetName()
            if test(t.GetName()):
                add({'kind': 'take', 'path': p, 'current': t == td.GetCurrentTake()})
            tw(t.GetDown(), p)
            t = t.GetNext()
    if td:
        tw(td.GetMainTake(), '')

kit_result({'ok': len(hits) > 0, 'q': q, 'source': src, 'objects_scanned': nobj, 'matches': len(hits),
            'capped': len(hits) >= cap, 'hits': hits})
