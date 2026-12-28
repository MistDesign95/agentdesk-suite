"""Run offline with Python 3.11+, no MD or third-party imports."""
import ast, sys, tempfile, unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
import md_wire as w
import md_geometry as g

class Checks(unittest.TestCase):
    def test_names(self):
        self.assertEqual(w.slug("Sample_2A"),"Sample_2A")
        for x in ["../x","A:stream","test.obj","//invalid","NUL","lpt1","/dir","a"*64,"", "a\n"]:
            self.assertRaises(ValueError,w.slug,x)
    def test_polygons(self):
        value=lambda xy: g.panels([{"name":"Panel_A","points_mm":xy}])
        self.assertEqual(value([[0,0],[100,0],[100,125],[0,125]])[0][2],12500)
        for xy in [[[0,0],[20,20],[0,20],[30,0]],[[0,0],[1,2],[0,0]],[[0,0],[50,12],[float('nan'),0]]]:
            self.assertRaises(ValueError,value,xy)
    def test_types(self):
        self.assertRaises(ValueError,g.boolean,1)
        self.assertRaises(ValueError,g.integer,True,1,30)
        self.assertRaises(ValueError,g.number,float("inf"),0,10)
        self.assertRaises(ValueError,w.invoke,"exec",{"code":"None"})
    def test_obj(self):
        with tempfile.TemporaryDirectory() as box:
            a,b=g.INPUT,g.STATE
            try:
                g.INPUT=g.STATE=Path(box)
                src=g.INPUT/"Test.obj"
                src.write_text("mtllib any.mtl\nv 0 0 0\nv 12 0 0\nv 0 12 0\nvt 0 0\nvt 1 0\nvt 0 1\nvt 1 0\nf 1/1 2/4 3/3\n")
                dest,info=g.clean_mesh("Test","cm",True)
                self.assertEqual(info['span_mm'],[120.,120.,0.])
                self.assertEqual(info['unique_uvs'],3)
                self.assertIn('f 1/1 2/2 3/3',dest.read_text())
                self.assertNotIn('mtllib',dest.read_text())
                for s in ["call bad","v nan 1 2","v 0 0 0\nf 1 2 3","v 0 0 0\nv 10 0 0\nv 0 10 0\nf 1 2 3"]:
                    src.write_text(s)
                    self.assertRaises(ValueError,g.clean_mesh,"Test","cm",True)
            finally:
                g.INPUT,g.STATE=a,b
    def test_projects(self):
        for script in Path(__file__).resolve().parent.glob("*.py"):
            ast.parse(script.read_text(encoding="utf8"))
    def test_envelope(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest=Path(tmp)/'ok.json'
            w.send(dest,{"out":"版片"})
            self.assertEqual(w.read(dest),{"out":"版片"})
            self.assertRaises(ValueError,w.send,dest,{"key":"a"*(w.MAX_BYTES+10)})
            self.assertEqual(w.read(dest),{"out":"版片"})
            self.assertEqual(len(list(Path(tmp).iterdir())),1)
if __name__=="__main__":
    unittest.main()
