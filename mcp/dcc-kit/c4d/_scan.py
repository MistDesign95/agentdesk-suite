# dcc-kit/c4d/_scan.py - shared read-only scene scan, inlined by run.py via "# kit:include _scan.py".
# Runs INSIDE Cinema 4D (exec_python). Reads only; never changes the document.
import c4d, json, os, math

KIT_ALL = ['doc', 'tree', 'transform', 'visibility', 'tags', 'materials', 'takes', 'keys', 'params', 'points']
KIT_DEFAULT = ['doc', 'tree', 'transform', 'visibility', 'tags', 'materials', 'takes']


def kit_include(p, default=None):
    inc = p.get('include') or (default or KIT_DEFAULT)
    if isinstance(inc, str):
        inc = [s.strip() for s in inc.split(',') if s.strip()]
    if 'all' in inc:
        inc = KIT_ALL
    return set(inc)


def kit_load(spec):
    """'active' / None -> active document; a path -> loaded copy (not inserted, active doc untouched)."""
    if not spec or spec == 'active':
        return c4d.documents.GetActiveDocument(), 'active'
    if not os.path.isfile(spec):
        raise RuntimeError('file not found: ' + spec)
    flags = c4d.SCENEFILTER_OBJECTS | c4d.SCENEFILTER_MATERIALS
    doc = c4d.documents.LoadDocument(spec, flags, None)
    if doc is None:
        raise RuntimeError('LoadDocument failed: ' + spec)
    return doc, spec


def kit_simple(v, depth=0):
    if v is None or isinstance(v, (bool, int, str)):
        return v
    if isinstance(v, float):
        return round(v, 6) if math.isfinite(v) else str(v)
    if isinstance(v, c4d.Vector):
        return [round(v.x, 6), round(v.y, 6), round(v.z, 6)]
    if isinstance(v, c4d.Matrix):
        return [kit_simple(v.off), kit_simple(v.v1), kit_simple(v.v2), kit_simple(v.v3)]
    if isinstance(v, c4d.BaseTime):
        return round(v.Get(), 6)
    if isinstance(v, c4d.BaseList2D):
        return {'link': v.GetName(), 'type': v.GetTypeName()}
    return None


def kit_vec(v):
    return [round(v.x, 6), round(v.y, 6), round(v.z, 6)]


def kit_tracks(node, cap):
    rows = []
    for t in node.GetCTracks():
        c = t.GetCurve()
        n = c.GetKeyCount()
        keys = []
        for i in range(min(n, cap)):
            k = c.GetKey(i)
            keys.append([round(k.GetTime().Get(), 6), round(k.GetValue(), 6), int(k.GetInterpolation())])
        did = t.GetDescriptionID()
        rows.append({'track': t.GetName(), 'id': [did[i].id for i in range(did.GetDepth())], 'count': n, 'keys': keys})
    return rows


def kit_params(node, cap):
    out = {}
    bc = node.GetDataInstance()
    if bc is None:
        return out
    for i, (k, v) in enumerate(bc):
        if i >= cap:
            break
        s = kit_simple(v)
        if s is not None:
            out[str(k)] = s
    return out


def kit_scan(doc, p):
    inc = kit_include(p)
    under = p.get('under') or ''
    name_has = p.get('name') or ''
    max_points = int(p.get('max_points', 2000))
    max_keys = int(p.get('max_keys', 400))
    max_params = int(p.get('max_params', 300))
    data = {}
    if 'doc' in inc:
        rd = doc.GetActiveRenderData()
        cam = None
        try:
            bd = doc.GetActiveBaseDraw()
            cam = bd.GetSceneCamera(doc) if bd else None
        except Exception:
            cam = None
        take = doc.GetTakeData()
        data['doc'] = {
            'path': os.path.join(doc.GetDocumentPath() or '', doc.GetDocumentName() or ''),
            'fps': doc.GetFps(),
            'min': doc.GetMinTime().GetFrame(doc.GetFps()),
            'max': doc.GetMaxTime().GetFrame(doc.GetFps()),
            'now': doc.GetTime().GetFrame(doc.GetFps()),
            'camera': cam.GetName() if cam else None,
            'render': {'name': rd.GetName(), 'w': rd[c4d.RDATA_XRES], 'h': rd[c4d.RDATA_YRES],
                       'from': rd[c4d.RDATA_FRAMEFROM].GetFrame(doc.GetFps()), 'to': rd[c4d.RDATA_FRAMETO].GetFrame(doc.GetFps()),
                       'path': rd[c4d.RDATA_PATH]} if rd else None,
            'take': take.GetCurrentTake().GetName() if take and take.GetCurrentTake() else None,
        }
    objs = []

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

    for o, path in walk(doc.GetFirstObject(), ''):
        if under and not path.startswith(under):
            continue
        if name_has and name_has not in o.GetName():
            continue
        row = {'path': path, 'type': o.GetTypeName()}
        if 'transform' in inc:
            row['pos'] = kit_vec(o.GetRelPos()); row['rot'] = kit_vec(o.GetRelRot()); row['scale'] = kit_vec(o.GetRelScale())
            row['gpos'] = kit_vec(o.GetMg().off)
        if 'visibility' in inc:
            row['editor'] = o[c4d.ID_BASEOBJECT_VISIBILITY_EDITOR]; row['render'] = o[c4d.ID_BASEOBJECT_VISIBILITY_RENDER]
            try:
                row['enabled'] = bool(o[c4d.ID_BASEOBJECT_GENERATOR_FLAG])
            except Exception:
                pass
            lay = o.GetLayerObject(doc)
            if lay:
                row['layer'] = lay.GetName()
        if 'tags' in inc:
            tags = []
            for t in o.GetTags():
                tr = {'type': t.GetTypeName(), 'name': t.GetName()}
                if t.CheckType(c4d.Ttexture):
                    m = t[c4d.TEXTURETAG_MATERIAL]
                    tr['material'] = m.GetName() if m else None
                tags.append(tr)
            row['tags'] = tags
        if o.CheckType(c4d.Opoint):
            row['npoints'] = o.GetPointCount()
            if o.CheckType(c4d.Opolygon):
                row['npolys'] = o.GetPolygonCount()
            if 'points' in inc:
                row['points'] = [kit_vec(v) for v in o.GetAllPoints()[:max_points]]
        if 'keys' in inc:
            tr = kit_tracks(o, max_keys)
            for i, t in enumerate(o.GetTags()):
                for x in kit_tracks(t, max_keys):
                    x['tag'] = '%d:%s' % (i, t.GetName()); tr.append(x)
            if tr:
                row['tracks'] = tr
        if 'params' in inc:
            row['params'] = kit_params(o, max_params)
        objs.append(row)
    if 'tree' in inc or len(inc & {'transform', 'visibility', 'tags', 'keys', 'params', 'points'}):
        data['objects'] = objs
    if 'materials' in inc:
        mats = []
        m = doc.GetFirstMaterial()
        while m:
            mats.append({'name': m.GetName(), 'type': m.GetTypeName()})
            m = m.GetNext()
        data['materials'] = mats
    if 'takes' in inc:
        td = doc.GetTakeData()
        takes = []
        if td:
            def tw(t, pre):
                while t:
                    takes.append(pre + t.GetName())
                    tw(t.GetDown(), pre + t.GetName() + '/')
                    t = t.GetNext()
            tw(td.GetMainTake(), '')
        data['takes'] = takes
    return data


def kit_write(out, data):
    if not out:
        return None
    d = os.path.dirname(out)
    if d and not os.path.isdir(d):
        os.makedirs(d)
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    return out


def kit_result(obj):
    # run.py picks up the LAST line starting with KIT_RESULT
    print('KIT_RESULT ' + json.dumps(obj, ensure_ascii=False))
