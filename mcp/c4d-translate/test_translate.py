"""Offline unit & integration tests for c4d-translate (zero live C4D dependency)."""

from __future__ import annotations

import ast
import copy
import hashlib
import io
import json
import pathlib
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest.mock import MagicMock

import host_core
import mcp_client
import overview
import plan_diff
import render_qa
import scene_create
import translate
from renderers import ADAPTERS, RendererAdapter, export_host_renderer_config, load_custom_renderers, summarize_renderer_warnings
from renderers.base import RendererParamSpec


def sample_model() -> dict:
    return {
        "format": 1,
        "document": {
            "name": "demo.c4d",
            "path": r"sample/demo.c4d",
            "fps": 30.0,
            "minFrame": 0.0,
            "maxFrame": 120.0,
            "currentFrame": 0.0,
            "activeCameraId": "cam-001",
            "activeTakeId": "take-main",
            "activeRenderDataName": "Standard_HD",
            "activeEngineId": 0,
        },
        "renderers": {
            "enabledAdapters": ["standard"],
            "unsupportedDetected": ["octane"],
        },
        "layers": [
            {"id": "lay-1", "name": "LockedLayer", "parentId": None, "locked": True, "view": True, "render": True, "solo": False}
        ],
        "objects": [
            {
                "id": "cam-001",
                "name": "MainCam",
                "path": "MainCam",
                "typeId": 5103,
                "typeName": "Camera",
                "parentId": None,
                "layer": None,
                "locked": False,
                "editorMode": 2,
                "renderMode": 2,
                "transform": {"position": [0.0, 100.0, -300.0], "rotationDeg": [0.0, -10.0, 0.0], "scale": [1.0, 1.0, 1.0]},
                "params": {"focalLength": 35.0, "aperture": 36.0, "filmOffsetX": 0.0, "filmOffsetY": 0.0, "fstop": 8.0, "focusDistance": 300.0},
                "tags": [],
                "drivers": [],
                "tracks": {
                    "position.z": {
                        "descId": "903.1002",
                        "category": "value",
                        "unit": "raw",
                        "count": 2,
                        "keys": [
                            {
                                "frame": 0.0,
                                "value": -300.0,
                                "interp": "spline",
                                "tangents": [-5.0, 0.0, 5.0, 10.0],
                                "flags": {"auto": False, "clamp": True, "break": False, "lockO": False, "lockT": False, "lockL": False, "weighted": False},
                            },
                            {
                                "frame": 30.0,
                                "value": -200.0,
                                "interp": "spline",
                                "tangents": [-5.0, -10.0, 5.0, 0.0],
                                "flags": {"auto": False, "clamp": True, "break": False, "lockO": False, "lockT": False, "lockL": False, "weighted": False},
                            },
                        ],
                    }
                },
            },
            {
                "id": "lgt-001",
                "name": "Light_A",
                "path": "Rig/Light_A",
                "typeId": 5102,
                "typeName": "Light",
                "parentId": "rig-001",
                "layer": None,
                "locked": False,
                "editorMode": 2,
                "renderMode": 2,
                "transform": {"position": [100.0, 200.0, -100.0], "rotationDeg": [15.0, -20.0, 0.0], "scale": [1.0, 1.0, 1.0]},
                "params": {"color": [1.0, 0.95, 0.9], "brightness": 1.5, "lightType": 8, "areaSizeX": 200.0, "areaSizeY": 100.0},
                "tags": [],
                "drivers": [],
                "tracks": {},
            },
            {
                "id": "lgt-002",
                "name": "Light_B",
                "path": "Rig/Light_B",
                "typeId": 5102,
                "typeName": "Light",
                "parentId": "rig-001",
                "layer": None,
                "locked": False,
                "editorMode": 2,
                "renderMode": 2,
                "transform": {"position": [-100.0, 200.0, -100.0], "rotationDeg": [-15.0, -20.0, 0.0], "scale": [1.0, 1.0, 1.0]},
                "params": {"color": [0.9, 0.95, 1.0], "brightness": 1.0, "lightType": 8, "areaSizeX": 200.0, "areaSizeY": 100.0},
                "tags": [],
                "drivers": [],
                "tracks": {},
            },
            {
                "id": "drv-001",
                "name": "AimedCam",
                "path": "AimedCam",
                "typeId": 5103,
                "typeName": "Camera",
                "parentId": None,
                "layer": None,
                "locked": False,
                "editorMode": 2,
                "renderMode": 2,
                "transform": {"position": [0.0, 0.0, -100.0], "rotationDeg": [0.0, 0.0, 0.0], "scale": [1.0, 1.0, 1.0]},
                "params": {"focalLength": 50.0},
                "tags": [{"typeId": 5676, "typeName": "Target", "name": "Target"}],
                "drivers": ["target-tag"],
                "tracks": {},
            },
            {
                "id": "lck-001",
                "name": "LockedCube",
                "path": "LockedCube",
                "typeId": 5159,
                "typeName": "Cube",
                "parentId": None,
                "layer": "LockedLayer",
                "locked": True,
                "editorMode": 2,
                "renderMode": 2,
                "transform": {"position": [0.0, 0.0, 0.0], "rotationDeg": [0.0, 0.0, 0.0], "scale": [1.0, 1.0, 1.0]},
                "params": {},
                "tags": [],
                "drivers": [],
                "tracks": {},
            },
        ],
        "materials": [
            {
                "id": "mat-std",
                "name": "Clay",
                "typeId": 5703,
                "typeName": "Material",
                "renderer": "standard",
                "opaque": False,
                "params": {"useColor": True, "color": [0.8, 0.8, 0.8], "colorBrightness": 1.0, "roughness": 0.5},
                "shaderLinks": {},
            },
            {
                "id": "mat-tex",
                "name": "Textured",
                "typeId": 5703,
                "typeName": "Material",
                "renderer": "standard",
                "opaque": False,
                "params": {"useColor": True, "color": [1.0, 1.0, 1.0]},
                "shaderLinks": {"color": "Bitmap"},
            },
            {
                "id": "mat-oc",
                "name": "LegacyOctane",
                "typeId": 1029501,
                "typeName": "Octane Material",
                "renderer": "octane",
                "nodeSpace": None,
                "opaque": True,
                "params": {},
                "shaderLinks": {},
            },
        ],
        "renderData": [
            {
                "name": "Standard_HD",
                "active": True,
                "engineId": 0,
                "width": 1920.0,
                "height": 1080.0,
                "frameRate": 30.0,
                "frameSequence": 1,
                "frameFrom": 0.0,
                "frameTo": 120.0,
                "saveImage": False,
                "path": "",
                "videoPosts": [],
            }
        ],
        "takes": [
            {
                "id": "take-main",
                "name": "主要",
                "isMain": True,
                "parentId": None,
                "checked": True,
                "cameraId": "cam-001",
                "renderDataName": "Standard_HD",
                "overrides": [],
            }
        ],
        "assets": [{"filename": r"sample/tex\wood.png", "exists": True}],
    }


class TestHostScriptAndMCP(unittest.TestCase):
    def test_host_script_valid_python_ast(self) -> None:
        self.assertIsNotNone(ast.parse(host_core.get_host_script()))
        self.assertIsNotNone(ast.parse(render_qa.HOST_RENDER_SCRIPT))
        self.assertIsNotNone(ast.parse(scene_create.HOST_CREATE_SCRIPT))

    def test_mcp_sse_and_json_parsing(self) -> None:
        sse = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"ok\\":true,\\"session_id\\":\\"abc\\"}"}]}}\n'
        parsed = mcp_client.parse_mcp_response(sse)
        payload = mcp_client.extract_tool_payload(parsed, "ping")
        self.assertEqual(payload, {"ok": True, "session_id": "abc"})

        raw_json = '{"jsonrpc":"2.0","id":2,"result":{"structuredContent":{"documents":[]}}}'
        parsed2 = mcp_client.parse_mcp_response(raw_json)
        self.assertEqual(mcp_client.extract_tool_payload(parsed2, "list_documents"), {"documents": []})

    def test_render_guard_blocks_exec_python_and_ignores_queue_bloat(self) -> None:
        fake_transport = MagicMock()
        fake_transport.calls = []
        fake_transport.call_tool.side_effect = [
            {"ok": True, "session_id": "s1"},
            {"rendering": False, "interactive_preview": False, "queue_rendering": True, "queue": [{"index": i} for i in range(500)]},
        ]
        sess = mcp_client.C4DSession(fake_transport)
        with self.assertRaisesRegex(RuntimeError, "queue_rendering"):
            sess.assert_idle_for_python()

    def test_open_isolated_copy_refuses_already_open_path(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            f = pathlib.Path(td) / "scene.c4d"
            f.write_bytes(b"C4D")
            fake_transport = MagicMock()
            fake_transport.calls = []
            fake_transport.call_tool.side_effect = [
                {"ok": True, "session_id": "s1"},
                {"rendering": False, "interactive_preview": False, "queue_rendering": False},
                {"documents": [{"index": 0, "name": "scene.c4d", "path": td}]},
            ]
            sess = mcp_client.C4DSession(fake_transport)
            with self.assertRaisesRegex(RuntimeError, "模态弹窗"):
                sess.open_isolated_copy(f)


class TestRenderers(unittest.TestCase):
    def test_renderer_config_and_octane_warning(self) -> None:
        cfg = export_host_renderer_config()
        names = [a["name"] for a in cfg["adapters"]]
        self.assertIn("standard", names)
        self.assertIn("octane", cfg["unsupported"])
        self.assertIn("redshift", cfg["unsupported"])

        warnings = summarize_renderer_warnings(sample_model())
        self.assertEqual(len(warnings), 1)
        self.assertIn("Octane", warnings[0])

    def test_custom_adapter_extensibility(self) -> None:
        custom = RendererAdapter(
            name="my_custom_npr",
            display_name="My Custom NPR",
            engine_ids=(1099001,),
            material_type_ids=(1099002,),
            material_params=(RendererParamSpec("inkWidth", "5001", "float", 0.0, 20.0),),
        )
        self.assertTrue(custom.detect_engine(1099001))
        self.assertTrue(custom.detect_material(1099002))
        self.assertEqual(custom.validate_material_value("inkWidth", 3.5), 3.5)
        with self.assertRaises(ValueError):
            custom.validate_material_value("inkWidth", 99.0)


class TestPlanAndDiff(unittest.TestCase):
    def test_plan_wildcard_curves_takes_and_material(self) -> None:
        m = sample_model()
        edit_doc = {
            "schema": plan_diff.SCHEMA,
            "base": "dummy",
            "takes": [{"name": "Shot_Alt", "copy": "主要", "camera": "MainCam"}],
            "edits": [
                {"object": "MainCam", "param": "focalLength", "value": 50},
                {"object": "MainCam", "track": "position.z", "gain": 0.5, "pivot": -200, "shift": 5},
                {"object": "Light_*", "track": "rotation.h", "keys": [[0, 0], [20, 30]], "ease": "smooth", "stagger": 4, "falloff": 0.5},
                {"object": "Rig/Light_A", "take": "Shot_Alt", "param": "renderMode", "value": 1},
                {"material": "Clay", "param": "color", "value": [0.2, 0.4, 0.6]},
            ],
        }
        compiled = plan_diff.compile_plan(m, edit_doc)
        self.assertEqual(len(compiled["takes"]), 1)
        self.assertEqual(len(compiled["ops"]), 6)

        # Verify tangent scaling & shift on MainCam position.z
        cam_tr = next(op for op in compiled["ops"] if op["kind"] == "track_keys" and op["targetId"] == "cam-001")
        self.assertEqual(cam_tr["afterKeys"][0]["frame"], 5.0)
        self.assertEqual(cam_tr["afterKeys"][0]["value"], -250.0)
        self.assertEqual(cam_tr["afterKeys"][0]["tangents"], [-5.0, 0.0, 5.0, 5.0])  # vRight 10 * 0.5

        # Verify stagger + falloff + NBIT_CKEY_AUTO/CLAMP on Light_*
        lgt_ops = [op for op in compiled["ops"] if op["kind"] == "track_keys" and op["targetId"].startswith("lgt-")]
        self.assertEqual(len(lgt_ops), 2)
        self.assertEqual(lgt_ops[0]["afterKeys"][1]["frame"], 20.0)
        self.assertEqual(lgt_ops[0]["afterKeys"][1]["value"], 30.0)
        self.assertTrue(lgt_ops[0]["afterKeys"][0]["flags"]["auto"])
        self.assertTrue(lgt_ops[0]["afterKeys"][0]["flags"]["clamp"])
        self.assertEqual(lgt_ops[1]["afterKeys"][0]["frame"], 4.0)
        self.assertEqual(lgt_ops[1]["afterKeys"][1]["frame"], 24.0)
        self.assertEqual(lgt_ops[1]["afterKeys"][1]["value"], 15.0)

        # Simulate reopen after snapshot & verify zero differences!
        after = copy.deepcopy(m)
        after["objects"][0]["params"]["focalLength"] = 50.0
        after["objects"][0]["tracks"]["position.z"]["keys"] = copy.deepcopy(cam_tr["afterKeys"])
        for idx, l_op in enumerate(lgt_ops, start=1):
            sim_keys = []
            for k in l_op["afterKeys"]:
                ck = {kk: vv for kk, vv in k.items() if kk != "_autoTangents"}
                ck["tangents"] = [-3.0, 0.0, 3.0, 1.5]  # simulate C4D auto-computed tangents
                sim_keys.append(ck)
            after["objects"][idx]["tracks"]["rotation.h"] = {
                "descId": "904.1000",
                "category": "value",
                "unit": "deg",
                "count": 2,
                "keys": sim_keys,
            }
            after["objects"][idx]["transform"]["rotationDeg"][0] = 0.0
        after["materials"][0]["params"]["color"] = [0.2, 0.4, 0.6]
        after["takes"].append({
            "id": "take:主要/Shot_Alt",
            "name": "Shot_Alt",
            "isMain": False,
            "parentId": "take-main",
            "checked": True,
            "cameraId": "cam-001",
            "renderDataName": None,
            "overrides": [{"targetId": "lgt-001", "targetName": "Light_A", "params": {"902": 1}}],
        })

        diffs = plan_diff.differences(m, after, compiled, ignore_doc_path=True)
        self.assertEqual(diffs, [])

        # Introduce an unintended drift on an untouched object -> MUST be caught!
        after["objects"][4]["transform"]["position"][0] = 9.0
        drift = plan_diff.differences(m, after, compiled, ignore_doc_path=True)
        self.assertTrue(any("objects[4]/transform/position[0]" in d["path"] for d in drift))

    def test_safety_blocks(self) -> None:
        m = sample_model()

        # 1. Octane material blocked with explicit notice
        with self.assertRaisesRegex(ValueError, "Octane"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "edits": [
                {"material": "LegacyOctane", "param": "color", "value": [1, 0, 0]}
            ]})

        # 2. Target-tagged camera rotation blocked
        with self.assertRaisesRegex(ValueError, "target-tag"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "edits": [
                {"object": "AimedCam", "track": "rotation.h", "value": 45}
            ]})

        # 3. Locked layer object blocked
        with self.assertRaisesRegex(ValueError, "锁定图层"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "edits": [
                {"object": "LockedCube", "track": "position.x", "value": 10}
            ]})

        # 4. Material channel masked by shader link requires clearShader: true
        with self.assertRaisesRegex(ValueError, "clearShader"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "edits": [
                {"material": "Textured", "param": "color", "value": [1, 0, 0]}
            ]})

        # 5. Writing Take override onto Main Take blocked
        with self.assertRaisesRegex(ValueError, "主 Take"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "edits": [
                {"object": "Rig/Light_A", "take": "主要", "param": "renderMode", "value": 1}
            ]})

        # 6. Position gain without pivot blocked
        with self.assertRaisesRegex(ValueError, "pivot"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "edits": [
                {"object": "MainCam", "track": "position.z", "gain": 0.5}
            ]})


class TestOfflineCLI(unittest.TestCase):
    def _write_bundle(self, root: pathlib.Path, model: dict) -> pathlib.Path:
        data = root / "data"
        data.mkdir(parents=True)
        base_c4d = data / "base.c4d"
        base_c4d.write_bytes(b"FAKE_C4D_BYTES_V1")
        map_path = data / "map.json"
        translate.save_json(map_path, model, pretty=False)
        meta = {
            "schema": plan_diff.SCHEMA,
            "toolVersion": translate.TOOL_VERSION,
            "source": r"sample/demo.c4d",
            "baseHash": translate.sha256_file(base_c4d),
            "mapHash": translate.sha256_file(map_path),
            "readMode": "copy",
        }
        manifest_path = data / "manifest.json"
        translate.save_json(manifest_path, meta, pretty=True)
        edit_path = root / "edit.ai.json"
        translate.save_json(
            edit_path,
            {"schema": plan_diff.SCHEMA, "base": translate.sha256_file(manifest_path), "edits": []},
            pretty=True,
        )
        return edit_path

    def test_overview_show_plan_and_zero_edit_build(self) -> None:
        m = sample_model()
        ov = overview.render_overview(m, {"source": r"sample/demo.c4d", "baseHash": "abc"})
        self.assertIn("Octane", ov)
        self.assertIn("MainCam", ov)

        with tempfile.TemporaryDirectory() as td:
            ai_dir = pathlib.Path(td) / "AI"
            edit_path = self._write_bundle(ai_dir, m)

            buf = io.StringIO()
            with redirect_stdout(buf):
                translate.main(["show", str(edit_path), "MainCam", "--summary"])
            summary = json.loads(buf.getvalue())
            self.assertEqual(summary["tracks"][0]["min"]["value"], -300.0)
            self.assertEqual(summary["tracks"][0]["max"]["value"], -200.0)

            buf2 = io.StringIO()
            with redirect_stdout(buf2):
                translate.main(["plan", str(edit_path)])
            planned = json.loads(buf2.getvalue())
            self.assertEqual(planned["opCount"], 0)
            self.assertTrue(planned["snapshotWritable"])

            # Zero-edit build must succeed offline via byte-copy with hash verification
            out_dir = pathlib.Path(td) / "v2"
            buf3 = io.StringIO()
            with redirect_stdout(buf3):
                translate.main(["build", str(edit_path), "-o", str(out_dir)])
            self.assertTrue((out_dir / "result.c4d").is_file())
            report = json.loads((out_dir / "audit" / "report.json").read_text(encoding="utf-8"))
            self.assertEqual(report["status"], "passed")
            self.assertEqual(report["method"], "byte-copy")
            self.assertEqual(report["differences"], [])

    def test_custom_cli_renderer_registry_mounting(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            reg = pathlib.Path(td) / "custom_registry.json"
            reg.write_text(
                json.dumps({
                    "schema": "c4d-translate-custom-renderers/1",
                    "renderers": [
                        {
                            "name": "my-npr",
                            "displayName": "自建卡通渲染器",
                            "engineIds": [1099001],
                            "materialTypeIds": [1099002],
                            "cli": "python tools/npr_cli.py --help",
                            "docPath": "tools/npr/README.md",
                            "summary": "请使用 npr_cli 控制描边和材质。",
                        }
                    ],
                }),
                encoding="utf-8",
            )
            loaded = load_custom_renderers(reg)
            self.assertIn("my-npr", loaded)
            m = sample_model()
            m["renderers"]["unsupportedDetected"] = ["my-npr"]
            warnings = summarize_renderer_warnings(m, reg)
            self.assertEqual(len(warnings), 1)
            self.assertIn("npr_cli.py", warnings[0])
            self.assertIn("tools/npr/README.md", warnings[0])


class TestPhase2RenderAndCreate(unittest.TestCase):
    def test_png_codec_and_roi_pixel_metrics(self) -> None:
        # 4x2 image A: all solid gray (100, 100, 100, 255)
        rgba_a = bytes([100, 100, 100, 255] * 8)
        # 4x2 image B: pixel (2, 1) changed to (140, 100, 100, 255)
        rgba_b = bytearray(rgba_a)
        idx = (1 * 4 + 2) * 4
        rgba_b[idx] = 140
        png_a = render_qa.encode_png_rgba(4, 2, rgba_a)
        png_b = render_qa.encode_png_rgba(4, 2, bytes(rgba_b))
        dec_a = render_qa.decode_png(png_a)
        dec_b = render_qa.decode_png(png_b)
        self.assertEqual((dec_a["w"], dec_a["h"]), (4, 2))
        m_full = render_qa.pixel_metrics(dec_b, dec_a)
        self.assertEqual(m_full["changed"], 1)
        self.assertEqual(m_full["maxDiff"], 40)
        # ROI excluding (2, 1) -> zero diff
        m_left = render_qa.pixel_metrics(dec_b, dec_a, roi=(0, 0, 2, 2))
        self.assertEqual(m_left["changed"], 0)
        self.assertEqual(m_left["maxDiff"], 0)

    def test_frames_spec_and_scene_spec_validation(self) -> None:
        self.assertEqual(render_qa.parse_frames_spec("0,5,10:12", 0, 20), [0, 5, 10, 11, 12])
        self.assertEqual(render_qa.parse_frames_spec("all", 0, 3), [0, 1, 2, 3])
        with self.assertRaises(ValueError):
            render_qa.parse_frames_spec("0:50", 0, 20)

        spec = scene_create.validate_scene_spec({
            "document": {"fps": 30, "frameRange": [0, 60], "width": 640, "height": 360, "activeCamera": "Cam"},
            "materials": [{"name": "M1", "color": [0.2, 0.5, 0.8]}],
            "objects": [
                {"name": "Hero", "kind": "cube", "size": [100, 100, 100], "material": "M1"},
                {"name": "Cam", "kind": "camera", "position": [0, 100, -300], "lookAt": [0, 0, 0]},
            ],
        })
        self.assertEqual(spec["document"]["activeCamera"], "Cam")
        with self.assertRaisesRegex(ValueError, "lookAt"):
            scene_create.validate_scene_spec({
                "objects": [{"name": "C", "kind": "camera", "rotation": [0, 0, 0], "lookAt": [0, 0, 0]}]
            })

    def test_guide_topics_phase2(self) -> None:
        for topic in ("quick", "edit", "create", "render", "take", "renderers", "audit"):
            buf = io.StringIO()
            with redirect_stdout(buf):
                translate.main(["guide", topic])
            self.assertTrue(len(buf.getvalue().strip()) > 30)

    def test_review_regressions_v030(self) -> None:
        m = sample_model()

        # #01 duplicate ID rejected in compile_plan & differences
        m_dup = copy.deepcopy(m)
        m_dup["objects"].append(copy.deepcopy(m_dup["objects"][1]))
        with self.assertRaisesRegex(ValueError, "重复 ID"):
            plan_diff.compile_plan(m_dup, {"schema": plan_diff.SCHEMA, "base": "x", "edits": []})
        self.assertTrue(plan_diff.differences(m_dup, m_dup))

        # #05 string "false" for clearShader rejected, and clearShader with take rejected
        with self.assertRaisesRegex(ValueError, "布尔"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "edits": [
                {"material": "Textured", "param": "color", "value": [1, 0, 0], "clearShader": "false"}
            ]})
        with self.assertRaisesRegex(ValueError, "clearShader"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "takes": [{"name": "Alt"}], "edits": [
                {"material": "Textured", "param": "color", "take": "Alt", "value": [1, 0, 0], "clearShader": True}
            ]})

        # #06 Take cannot bypass locked layer or target-tag (including raw DescID)
        with self.assertRaisesRegex(ValueError, "锁定图层"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "takes": [{"name": "Alt"}], "edits": [
                {"object": "LockedCube", "param": "renderMode", "take": "Alt", "value": 1}
            ]})
        with self.assertRaisesRegex(ValueError, "target-tag"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "takes": [{"name": "Alt"}], "edits": [
                {"object": "AimedCam", "param": "param:904.1000", "take": "Alt", "value": 20}
            ]})

        # #10 vector + axis conflict rejected
        with self.assertRaisesRegex(ValueError, "重复编辑"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "edits": [
                {"object": "Light_A", "track": "position", "value": [1, 2, 3]},
                {"object": "Light_A", "track": "position.x", "value": 99},
            ]})

        # #12 light track rejected on camera
        with self.assertRaisesRegex(ValueError, "灯光"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "edits": [
                {"object": "MainCam", "track": "brightness", "keys": [[0, 1], [10, 2]]}
            ]})

        # #13 transform channel and raw DescID rejected in static param
        with self.assertRaisesRegex(ValueError, "track"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "edits": [
                {"object": "Light_A", "param": "rotation.h", "value": 90}
            ]})
        with self.assertRaisesRegex(ValueError, "原始 DescID"):
            plan_diff.compile_plan(m, {"schema": plan_diff.SCHEMA, "base": "x", "edits": [
                {"object": "Light_A", "param": "param:1100", "value": 1}
            ]})

        # #15 non-integer FPS rejected offline
        with self.assertRaisesRegex(ValueError, "整数"):
            scene_create.validate_scene_spec({"document": {"fps": 23.976}, "objects": []})


if __name__ == "__main__":
    unittest.main()
