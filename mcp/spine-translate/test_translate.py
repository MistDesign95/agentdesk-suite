"""Offline tests, independent of the editor. Run python -B -m unittest test_translate."""
import tempfile,unittest,struct
from pathlib import Path
from author import apply,setup
import binary42 as b
import translate as t
from translate import fresh,pack_names,edit_stats,asset_audit,textures,verify,sha

class TranslatorTests(unittest.TestCase):
    def setUp(self):
        self.model={'bones':[{'name':'root'},{'name':'x1'},{'name':'x2'}],
            'animations':{'a':{'bones':{'x1':{'rotate':[{'time':0,'value':1,'curve':[.2,2,.8,-4]},{'time':1,'value':3}]}}}}}
    def test_clone(self):
        changes,_=apply(self.model,{'clips':[{'name':'b','copy':'a'}],'clip':'b','edits':[{'bone':'x1','gain':.5}]})
        self.assertEqual(changes,{'b':{('x1','rotate')}})
        a=self.model['animations']
        self.assertEqual(a['a']['bones']['x1']['rotate'][0]['curve'],[.2,2,.8,-4])
        self.assertEqual(a['b']['bones']['x1']['rotate'][0]['curve'],[.2,1,.8,-2])
    def test_editable_default(self):
        from copy import deepcopy
        changes,clones=apply(self.model,{'fps':30,'clip':'a','edits':[
            {'bone':'x1','keys':[[0,0],[15,-12],[45,4]]},
            {'bone':'x2','track':'translate','keys':[[0,0,1],[30,2,3]]}]})
        bones=self.model['animations']['a']['bones']
        keys=bones['x1']['rotate']
        self.assertEqual(len(keys),3)
        self.assertEqual(keys[0]['curve'][1::2],[0,-12])
        self.assertEqual(keys[1]['curve'][1::2],[-12,4])
        self.assertNotIn('curve',keys[-1])
        self.assertEqual(bones['x2']['translate'][0]['curve'][1::2],[0,2,1,3])
        out=deepcopy(self.model)
        self.assertFalse(verify(None,out,self.model,changes,clones))
        out['animations']['a']['bones']['x2']['translate'][0]['curve'].pop()
        self.assertIn('missing Bezier handles a/x2/translate key 0',verify(None,out,self.model,changes,clones))
    def test_explicit_interpolation_and_retiming(self):
        apply(self.model,{'clip':'a','edits':[
            {'bone':'x1','keys':[[0,0],[20,1]],'ease':'linear'},
            {'bone':'x2','keys':[[0,0],[20,1]],'ease':'stepped'},
            {'bone':'x*','gain':.5,'delay':2}]})
        bones=self.model['animations']['a']['bones']
        self.assertNotIn('curve',bones['x1']['rotate'][0])
        self.assertEqual(bones['x2']['rotate'][0]['curve'],'stepped')
    def test_chain(self):
        apply(self.model,{'clip':'a','fps':20,'edits':[{'bone':'x*','keys':[[0,0],[15,4]],'ease':'smooth','stagger':5,'falloff':.5}]})
        keys=self.model['animations']['a']['bones']['x2']['rotate']
        self.assertEqual(keys[1],{'time':1,'value':2})
        self.assertEqual(keys[0]['curve'],[.5,0,.75,2])
    def test_invalid(self):
        for item in [dict(bone='typo',gain=1),dict(bone='root',gain=2),dict(bone='x1',delay=-1),dict(bone='x1',keys=[[4,1],[4,2]]),dict(bone='x1',offset=float('nan'))]:
            with self.assertRaises(ValueError):apply(self.model,{'clip':'a','edits':[item]})
    def test_codec(self):
        for kind in b.names[:-1]:
            dim=b.dimensions(kind);a=[{'time':i,**{k:1.5 for k in dim}} for i in range(3)]
            a[0]['curve']=[.25,1.5,.75,1.5]*len(dim);a[1]['curve']='stepped'
            raw=b.track(kind,a)
            self.assertEqual(b.Cursor(raw,0).read_bone(),(kind,a,raw))
    def test_rig(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);p=root/'art.png'
            p.write_bytes(b'\x89PNG\r\n\x1a\n'+b'\0'*8+struct.pack('>II',40,80))
            r=setup({'origin':[0,80],'bones':[['root',None,0,80,10,80],['tip','root',0,0,10,0]],
                     'parts':[{'name':'art','at':[0,0],'bind':['root','tip'],'grid':[2,3]}]},root,30)
            m=r['skins'][0]['attachments']['art']['art']
            self.assertEqual((len(m['uvs']),len(m['triangles']),m['hull']),(24,36,10))
            self.assertEqual(r['bones'][1]['y'],80)
            self.assertNotEqual(fresh(root/'output'),fresh(root/'output'))
    def test_counts(self):
        changes,_=apply(self.model,{'clip':'a','edits':[{'bone':'x1','gain':.5},{'bone':'x1','offset':1},
                {'bone':'x1','track':'translate','keys':[[0,3,4],[30,9,7]],'ease':'smooth'},
                {'bone':'x2','keys':[[0,1],[15,2]],'ease':'stepped'}]})
        out=edit_stats(self.model,changes)
        self.assertEqual([out[k] for k in ('editedBones','editedTracks','editedKeys','editedControlValues')],[2,3,6,6])
        self.assertEqual(out['boneNames'],['x1','x2'])
        self.assertEqual(edit_stats(self.model,{})['editedTracks'],0)
    def test_channels(self):
        plan={'clip':'a','edits':[{'bone':'x1','track':'translate','keys':[[0,-4,3],[30,2,6]],'ease':'smooth'},
                {'bone':'x1','track':'translate','gain':.5},{'bone':'x1','track':'scale','keys':[[0,.5,1.5]],'gain':.5}]}
        apply(self.model,plan)
        t=self.model['animations']['a']['bones']['x1']
        self.assertEqual(t['translate'][0]['curve'],[1/3,-2,1-1/3,1,1/3,1.5,1-1/3,3])
        self.assertEqual(t['scale'][0],dict(time=0,x=.75,y=1.25))
    def test_images(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);src=root/'a.png';out=root/'images';src.write_bytes(b'abc')
            model={'skins':[{'name':'d','attachments':{'s':{'a':{},'b':{'path':'a'}}}}]}
            a=textures(model,root,out)
            self.assertEqual(a['copied'],1)
            self.assertEqual(asset_audit(out,a,{'a.png':sha(src)})['sameImagesAsRead'],True)
            self.assertIsNone(asset_audit(out,a)['sameImagesAsRead'])
            self.assertFalse(asset_audit(out,a,{'a.png':'wrong'})['sameImagesAsRead'])
            (out/'a.png').write_bytes(b'changed')
            self.assertEqual(asset_audit(out,a)['imageHashMismatches'],['a.png'])
    def test_untouched(self):
        from copy import deepcopy
        source=deepcopy(self.model)
        changes,clones=apply(self.model,{'clips':[{'name':'b','copy':'a'}],'clip':'b','edits':[{'bone':'x1','gain':.5}]})
        after=deepcopy(self.model)
        self.assertFalse(verify(source,after,self.model,changes,clones))
        after['animations']['a']['bones']['x1']['rotate'][0]['value']=9
        self.assertIn('other tracks: a',verify(source,after,self.model,changes,clones))
    def test_rule_groups_keep_order_and_deduplicate(self):
        groups=[]
        plan={'clip':'a','edits':[{'bone':['x2','x1'],'keys':[[0,0],[20,3]],'ease':'smooth'},
                                  {'bone':'x1','gain':.5}]}
        changes,_=apply(self.model,plan,groups)
        out=t.describe_edits(self.model,changes,groups)
        self.assertEqual(out['editedKeys'],4)
        self.assertEqual(out['editedControlValues'],4)
        self.assertEqual(out['rules'][0]['names'],'x2 x1')
        self.assertEqual([r['keys'] for r in out['rules']],[4,2])

    def test_summary_whole_clip_and_interpolation(self):
        self.model['animations']['a']['bones']['x2']={'rotate':[{'time':3,'value':9}]}
        apply(self.model,{'clips':[{'name':'b','copy':'a'}],'clip':'b',
              'edits':[{'bone':'x1','keys':[[0,-2],[12,5],[24,5]],'ease':'stepped'}]})
        info=t.summarize(self.model,{'name':'X','fps':30,'clip':'a'},['x1'],'rotate')
        a,b=info['tracks']
        self.assertEqual((a['lastFrame'],a['durationFrames']),(30,90))
        self.assertEqual(a['extrema']['value']['max']['incoming'],'bezier')
        self.assertEqual(b['extrema']['value']['max'],dict(frame=12,value=5,incoming='stepped'))
        self.assertIsNone(b['extrema']['value']['min']['incoming'])

    def test_summary_axes_and_filters(self):
        add={'name':'x','clip':'a','fps':25,'edits':[{'bone':'x1','track':'translate','ease':'linear','keys':[[0,0,2],[25,1,-1]]}]}
        apply(self.model,add)
        r,=t.summarize(self.model,add,['x1'],'translate','a')['tracks']
        self.assertEqual(r['extrema']['y']['min'],dict(frame=25,value=-1,incoming='linear'))
        self.assertEqual(r['extrema']['x']['min']['frame'],0)
        for bone,track,clip in [('missing',None,None),('x1','scale','a'),('x1',None,'bad')]:
            with self.assertRaises(ValueError):t.summarize(self.model,add,[bone],track,clip)

    def test_rig_mesh_guard(self):
        part={'type':'mesh','vertices':[1,0,0,0,1]*3,'uvs':[0,0,0,1,1,1],'triangles':[0,1,2]}
        def measure():return t.mesh_stats([('default','s','n',part)],1)
        self.assertEqual(measure()['vertices'],3)
        part['vertices'][4]=.7
        with self.assertRaisesRegex(ValueError,'weight sum'):measure()
        part['vertices'][4]=1
        part['triangles'][0]=4
        with self.assertRaisesRegex(ValueError,'triangle'):measure()

    def test_preview_no_writes_or_native(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            t.save(root/'actor.json',self.model)
            t.save(root/'edit.ai.json',dict(name='Actor',base='actor.json',clip='a',edits=[dict(bone='x1',gain=.3)]))
            before={f.name:t.sha(f) for f in root.iterdir()}
            with patch.object(t,'native',side_effect=AssertionError('Unexpected CLI')):
                result=t.preview(root/'edit.ai.json')
            self.assertTrue(result['previewOnly'])
            self.assertNotIn('pass',result)
            self.assertEqual(result['rules'][0]['controlValues'],2)
            self.assertEqual(before,{f.name:t.sha(f) for f in root.iterdir()})

    def test_guide_topics(self):
        from io import StringIO
        from contextlib import redirect_stdout
        for key,token in [('quick','--summary'),('edit','gain'),('rig','grid'),('audit','maxWeightSumError')]:
            buf=StringIO()
            with redirect_stdout(buf):t.guide(key)
            self.assertIn(token,buf.getvalue())
            self.assertNotIn('\n## ',buf.getvalue())


    def test_group(self):
        self.assertEqual(pack_names(['hair.01','hair.02','hair.03','face']),'hair.01..03 face')
if __name__=='__main__':unittest.main()
