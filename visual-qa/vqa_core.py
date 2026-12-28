#!/usr/bin/env python3
"""Visual QA CLI core engine (Phase 0: selfcheck + sheet).


Exit codes:
  0 = ok
  1 = audit / business validation failed (e.g. INCOMPLETE_AUDIT_METADATA)
  2 = usage / argument error or missing input path
  3 = decode failure or missing runtime dependency (never emits blank/black sheet)
"""

import argparse
import glob
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

VIDEO_EXTS = {'.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v', '.mts', '.ts'}
IMAGE_EXTS = {'.png', '.jpg', '.jpeg', '.tga', '.tif', '.tiff', '.bmp', '.webp'}
TOOL_DIR = Path(__file__).resolve().parent


def probe_dir_writable(dir_path):
    """Actually create, write, and unlink a probe file (never trust os.access(W_OK)).
    Returns (ok, detail_dict_preserving_real_exception_and_errno)."""
    p = Path(dir_path)
    created_dir = False
    probe_file = None
    try:
        if p.exists() and not p.is_dir():
            raise NotADirectoryError(f'path exists and is not a directory: {p}')
        if not p.exists():
            p.mkdir(parents=True, exist_ok=True)
            created_dir = True
        probe_file = p / f'.vqa-probe-{os.getpid()}-{int(time.time() * 1000000) % 1000000}.tmp'
        with open(probe_file, 'wb') as fh:
            fh.write(b'vqa-probe')
            fh.flush()
        probe_file.unlink()
        probe_file = None
        return True, {
            'path': str(p),
            'ok': True,
            'exception': None,
            'errno': None,
            'error': None,
            '_created_dir': created_dir,
        }
    except OSError as e:
        if probe_file and probe_file.exists():
            try:
                probe_file.unlink()
            except Exception:
                pass
        return False, {
            'path': str(p),
            'ok': False,
            'exception': type(e).__name__,
            'errno': getattr(e, 'errno', None),
            'error': str(e),
            '_created_dir': created_dir,
        }
    except Exception as e:
        if probe_file and probe_file.exists():
            try:
                probe_file.unlink()
            except Exception:
                pass
        return False, {
            'path': str(p),
            'ok': False,
            'exception': type(e).__name__,
            'errno': None,
            'error': str(e),
            '_created_dir': created_dir,
        }


def select_work_dir(explicit_work_dir=None, out_path=None):
    """Select a genuinely writable working directory by real file-write probing.
    Order when --work-dir is not passed:
      1) env VQA_WORK_DIR (if set)
      2) <tool_dir>\\.tmp
      3) %USERPROFILE%\\.vqa-tmp
      4) system TEMP (tempfile.gettempdir())
      5) <out_parent>\\.vqa-tmp (sheet fallback when output dir is writable)
    If explicit --work-dir is given, only that directory is probed (no silent fallback)."""
    candidates = []
    if explicit_work_dir:
        candidates.append(('arg:--work-dir', Path(explicit_work_dir)))
    else:
        env_wd = os.environ.get('VQA_WORK_DIR', '').strip()
        if env_wd:
            candidates.append(('env:VQA_WORK_DIR', Path(env_wd)))
        candidates.append(('tool:.tmp', TOOL_DIR / '.tmp'))
        user_home = os.environ.get('USERPROFILE') or os.path.expanduser('~')
        if user_home:
            candidates.append(('user:.vqa-tmp', Path(user_home) / '.vqa-tmp'))
        try:
            sys_tmp = os.environ.get('TEMP') or os.environ.get('TMP') or tempfile.gettempdir()
            if sys_tmp:
                candidates.append(('system:TEMP', Path(sys_tmp)))
        except Exception:
            pass
        if out_path:
            try:
                out_parent = Path(out_path).resolve().parent
                candidates.append(('out:.vqa-tmp', out_parent / '.vqa-tmp'))
            except Exception:
                pass

    attempts = []
    seen = set()
    for src_label, cand_path in candidates:
        norm = str(cand_path).lower()
        if norm in seen:
            continue
        seen.add(norm)
        ok, detail = probe_dir_writable(cand_path)
        detail['source'] = src_label
        created_dir = detail.pop('_created_dir', False)
        attempts.append(detail)
        if ok:
            return {
                'ok': True,
                'path': detail['path'],
                'source': src_label,
                'created_root': created_dir,
                'attempts': attempts,
            }

    summary_parts = []
    for a in attempts:
        eno = f' [Errno {a["errno"]}]' if a.get('errno') is not None else ''
        summary_parts.append(f"{a['source']}({a['path']}): {a['exception']}{eno}: {a['error']}")
    return {
        'ok': False,
        'path': None,
        'source': None,
        'created_root': False,
        'attempts': attempts,
        'error': 'no writable work directory found; attempts: ' + ' | '.join(summary_parts),
    }


def make_session_subdir(work_dir_root):
    root = Path(work_dir_root)
    sub = root / f'vqa-sheet-{os.getpid()}-{int(time.time() * 1000000) % 1000000}'
    sub.mkdir(parents=True, exist_ok=False)
    return sub


def validate_output_file_path(file_path, label='--out'):
    """Ensure target output path is not an existing directory and its parent can be created."""
    p = Path(file_path)
    if p.exists() and p.is_dir():
        return f'{label} points to an existing directory: {p}'
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
    except Exception as e:
        return f'cannot create parent directory for {label} ({p.parent}): {e}'
    return None


def write_json_atomic(payload, json_out_path):
    """Write JSON report atomically; returns (ok, error_msg). Cleans any tmp on error."""
    p = Path(json_out_path)
    if p.exists() and p.is_dir():
        return False, f'--json points to an existing directory: {p}'
    text = json.dumps(payload, ensure_ascii=False, indent=2) + '\n'
    tmp = p.parent / f'.{p.name}.{os.getpid()}.tmp'
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(text, encoding='utf-8')
        os.replace(tmp, p)
        return True, None
    except Exception as e:
        try:
            if tmp.exists():
                tmp.unlink()
        except Exception:
            pass
        return False, f'failed to write --json ({p}): {e}'


def emit_json(payload, json_out_path=None):
    """Always emit clean JSON to stdout. If --json write fails, emit ok:false JSON and return False."""
    if json_out_path:
        ok_w, err_w = write_json_atomic(payload, json_out_path)
        if not ok_w:
            err_payload = {
                'schema': payload.get('schema', 'vqa.error.v1'),
                'ok': False,
                'error_code': 'OUTPUT_WRITE_FAILED',
                'error': err_w,
                'warnings': payload.get('warnings', []),
            }
            if payload.get('schema') == 'vqa.sheet.v1':
                err_payload.update({
                    'mode': payload.get('mode'),
                    'input': payload.get('input'),
                    'source': payload.get('source'),
                    'time_level': payload.get('time_level'),
                    'pick_rule': None,
                    'layout': None,
                    'sheets': [],
                    'frames': [],
                    'elapsed_ms': payload.get('elapsed_ms', 0),
                })
            sys.stdout.write(json.dumps(err_payload, ensure_ascii=False, indent=2) + '\n')
            sys.stdout.flush()
            return False
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + '\n')
    sys.stdout.flush()
    return True


def find_ffmpeg():
    env_ff = os.environ.get('VQA_FFMPEG', '').strip()
    if env_ff and os.path.isfile(env_ff):
        return env_ff
    try:
        import imageio_ffmpeg  # type: ignore
        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and os.path.isfile(exe):
            return exe
    except Exception:
        pass
    found = shutil.which('ffmpeg')
    if found:
        return found
    return None


def probe_ffmpeg_version(ffmpeg_exe):
    if not ffmpeg_exe:
        return None, 'ffmpeg not found'
    try:
        r = subprocess.run(
            [ffmpeg_exe, '-version'],
            capture_output=True,
            text=True,
            encoding='utf-8',
            errors='replace',
            timeout=5,
        )
        if r.returncode != 0:
            return None, (r.stderr or r.stdout or 'ffmpeg -version failed').strip()[:200]
        first = (r.stdout or '').splitlines()[0] if r.stdout else ''
        m = re.search(r'ffmpeg version\s+([^\s]+)', first, re.I)
        return (m.group(1) if m else first[:60]), None
    except Exception as e:
        return None, str(e)


def cmd_selfcheck(args):
    py_info = {
        'ok': False,
        'path': sys.executable,
        'version': sys.version.split()[0],
        'pil': None,
        'numpy': None,
        'imageio_ffmpeg': None,
        'error': None,
    }
    missing = []

    try:
        import PIL  # type: ignore
        from PIL import Image  # type: ignore
        py_info['pil'] = getattr(PIL, '__version__', 'ok')
    except Exception as e:
        missing.append('Pillow')
        py_info['error'] = f'Pillow missing: {e}'

    try:
        import numpy as np  # type: ignore
        py_info['numpy'] = getattr(np, '__version__', 'ok')
    except Exception as e:
        missing.append('numpy')
        py_info['error'] = (py_info['error'] + '; ' if py_info['error'] else '') + f'numpy missing: {e}'

    try:
        import imageio_ffmpeg  # type: ignore
        py_info['imageio_ffmpeg'] = getattr(imageio_ffmpeg, '__version__', 'ok')
    except Exception:
        pass

    if py_info['pil'] and py_info['numpy']:
        try:
            from PIL import Image  # type: ignore
            import numpy as np  # type: ignore
            im = Image.new('RGBA', (4, 4), (10, 20, 30, 255))
            arr = np.asarray(im)
            if arr.shape != (4, 4, 4):
                raise RuntimeError(f'unexpected array shape {arr.shape}')
            py_info['ok'] = True
        except Exception as e:
            py_info['ok'] = False
            py_info['error'] = f'runtime smoke failed: {e}'

    ff_exe = find_ffmpeg()
    ff_ver, ff_err = probe_ffmpeg_version(ff_exe)
    ff_ok = bool(ff_exe and ff_ver and not ff_err)
    if not ff_ok:
        missing.append('ffmpeg')

    wd = select_work_dir(explicit_work_dir=getattr(args, 'work_dir', None))
    temp_writable = bool(wd['ok'])
    if wd.get('created_root') and wd.get('path'):
        try:
            Path(wd['path']).rmdir()  # remove empty auto-created dir after selfcheck probe
        except Exception:
            pass
    if not temp_writable:
        missing.append('writable_work_dir')

    skipped_pythons = []
    raw_skipped = os.environ.get('VQA_PYTHON_SKIPPED_JSON', '').strip()
    if raw_skipped:
        try:
            parsed_skip = json.loads(raw_skipped)
            if isinstance(parsed_skip, list):
                skipped_pythons = parsed_skip
        except Exception:
            skipped_pythons = []
    py_info['skipped'] = skipped_pythons

    cap_seq = bool(py_info['ok'])
    cap_vid = bool(py_info['ok'] and ff_ok and temp_writable)
    overall_ok = (cap_vid if args.require_video else (cap_seq and temp_writable))

    payload = {
        'schema': 'vqa.selfcheck.v1',
        'ok': overall_ok,
        'temp_writable': temp_writable,
        'capabilities': {
            'image_sequence': cap_seq,
            'video_mp4': cap_vid,
        },
        'work_dir': {
            'ok': temp_writable,
            'path': wd.get('path'),
            'source': wd.get('source'),
            'error': wd.get('error'),
            'attempts': wd.get('attempts', []),
        },
        'python': py_info,
        'skipped_pythons': skipped_pythons,
        'ffmpeg': {
            'ok': ff_ok,
            'path': ff_exe,
            'version': ff_ver,
            'error': ff_err,
        },
        'missing': missing,
    }
    ok_emit = emit_json(payload, args.json)
    if not ok_emit:
        return 3
    return 0 if overall_ok else 3


def fmt_timecode(sec):
    if sec is None or not math.isfinite(sec):
        return None
    if sec < 0:
        sec = 0.0
    total_ms = int(round(sec * 1000.0))
    ms = total_ms % 1000
    total_s = total_ms // 1000
    s = total_s % 60
    total_m = total_s // 60
    m = total_m % 60
    h = total_m // 60
    return f'{h:02d}:{m:02d}:{s:02d}.{ms:03d}'


def parse_ffmpeg_header(ffmpeg_exe, video_path):
    """Read authoritative container metadata from `ffmpeg -i` stderr.
    Never invents duration from sample frames."""
    r = subprocess.run(
        [ffmpeg_exe, '-hide_banner', '-i', str(video_path)],
        capture_output=True,
        text=True,
        encoding='utf-8',
        errors='replace',
        timeout=15,
    )
    stderr = r.stderr or ''
    if re.search(r'Invalid data found|No such file|could not find codec|Error opening input', stderr, re.I):
        return None, stderr.strip().splitlines()[-1] if stderr.strip() else 'ffmpeg could not open video'

    dur_sec = None
    m_dur = re.search(r'Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)', stderr)
    if m_dur:
        dur_sec = int(m_dur.group(1)) * 3600 + int(m_dur.group(2)) * 60 + float(m_dur.group(3))

    width = None
    height = None
    fps = None
    tbr = None
    video_line = None
    for line in stderr.splitlines():
        if re.search(r'Stream\s+#\d+:\d+.*Video:', line):
            video_line = line
            # Skip SAR/DAR ratios by matching resolution preceded by comma+space
            m_dim = re.search(r',\s*(\d{2,5})x(\d{2,5})(?:\s|,|\[|$)', line)
            if m_dim:
                width = int(m_dim.group(1))
                height = int(m_dim.group(2))
            m_fps = re.search(r'(\d+(?:\.\d+)?)\s*fps\b', line)
            if m_fps:
                fps = float(m_fps.group(1))
            m_tbr = re.search(r'(\d+(?:\.\d+)?)\s*tbr\b', line)
            if m_tbr:
                tbr = float(m_tbr.group(1))
            break

    if not video_line or not width or not height:
        return None, 'no decodable video stream or resolution found in media header'

    is_vfr_hint = False
    if fps and tbr and fps > 0 and tbr > 0:
        if abs(tbr - fps) / max(fps, tbr) > 0.15:
            is_vfr_hint = True

    total_frames = int(round(dur_sec * fps)) if (dur_sec is not None and fps is not None and fps > 0) else None
    return {
        'width': width,
        'height': height,
        'duration_sec': round(dur_sec, 6) if dur_sec is not None else None,
        'fps': round(fps, 6) if fps is not None else None,
        'tbr': round(tbr, 6) if tbr is not None else None,
        'is_vfr': is_vfr_hint,
        'total_frames': total_frames,
        'metadata_source': 'ffmpeg_header',
    }, None


def parse_showinfo_entries(stderr_text):
    """Extract (n, pts_time) pairs from ffmpeg showinfo filter output."""
    entries = []
    for line in (stderr_text or '').splitlines():
        if 'Parsed_showinfo' not in line and 'showinfo' not in line:
            continue
        m_n = re.search(r'\bn:\s*(\d+)', line)
        m_t = re.search(r'\bpts_time:\s*(-?\d+(?:\.\d+)?)', line)
        if m_t:
            n_val = int(m_n.group(1)) if m_n else len(entries)
            entries.append((n_val, float(m_t.group(1))))
    return entries


def extract_video_frame_at(ffmpeg_exe, video_path, target_sec, out_png, is_tail=False, duration_sec=None):
    """Extract one frame near target_sec and return its REAL pts_time from showinfo."""
    attempts = []
    if target_sec <= 0.001:
        attempts.append([
            ffmpeg_exe, '-hide_banner', '-y',
            '-i', str(video_path),
            '-vf', 'showinfo',
            '-frames:v', '1',
            str(out_png),
        ])
    elif is_tail:
        back = max(0.0, (duration_sec or target_sec) - 0.06)
        attempts.append([
            ffmpeg_exe, '-hide_banner', '-y',
            '-ss', f'{back:.4f}', '-copyts',
            '-i', str(video_path),
            '-vf', 'showinfo',
            '-frames:v', '1',
            str(out_png),
        ])
        attempts.append([
            ffmpeg_exe, '-hide_banner', '-y',
            '-sseof', '-0.35', '-copyts',
            '-i', str(video_path),
            '-vf', 'showinfo',
            '-frames:v', '1',
            str(out_png),
        ])
        attempts.append([
            ffmpeg_exe, '-hide_banner', '-y',
            '-sseof', '-1.0', '-copyts',
            '-i', str(video_path),
            '-vf', 'showinfo',
            '-frames:v', '1',
            str(out_png),
        ])
    else:
        # Use input seek + -copyts so showinfo reports the true original PTS (VFR-safe)
        attempts.append([
            ffmpeg_exe, '-hide_banner', '-y',
            '-ss', f'{target_sec:.4f}', '-copyts',
            '-i', str(video_path),
            '-vf', 'showinfo',
            '-frames:v', '1',
            str(out_png),
        ])

    last_err = 'failed to decode frame'
    for cmd in attempts:
        if out_png.exists():
            try:
                out_png.unlink()
            except Exception:
                pass
        r = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding='utf-8',
            errors='replace',
            timeout=30,
        )
        entries = parse_showinfo_entries(r.stderr)
        if r.returncode == 0 and out_png.is_file() and out_png.stat().st_size > 0 and entries:
            return entries[-1][1], None
        if r.stderr:
            lines = [ln.strip() for ln in r.stderr.splitlines() if ln.strip()]
            if lines:
                last_err = lines[-1][:200]
    return None, last_err


def detect_video_vfr_and_select_frames(ffmpeg_exe, video_path, target_indices, tmp_dir):
    """Exact frame-index extraction via select+showinfo (also detects VFR directly)."""
    uniq = sorted(set(i for i in target_indices if i >= 0))
    if not uniq:
        return [], False, 'no valid frame indices requested'
    expr = '+'.join(f'eq(n\\,{i})' for i in uniq)
    out_pat = str(tmp_dir / 'sel_%05d.png')
    cmd = [
        ffmpeg_exe, '-hide_banner', '-y',
        '-i', str(video_path),
        '-vf', f"showinfo,select='{expr}'",
        '-fps_mode', 'passthrough',
        out_pat,
    ]
    r = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding='utf-8',
        errors='replace',
        timeout=60,
    )
    if r.returncode != 0:
        lines = [ln.strip() for ln in (r.stderr or '').splitlines() if ln.strip()]
        return [], False, (lines[-1][:200] if lines else 'ffmpeg select failed')

    all_entries = parse_showinfo_entries(r.stderr)
    # Check VFR from actual inter-frame delta spread
    is_vfr = False
    if len(all_entries) >= 4:
        deltas = [
            all_entries[k][1] - all_entries[k - 1][1]
            for k in range(1, len(all_entries))
            if all_entries[k][1] > all_entries[k - 1][1]
        ]
        if deltas:
            mn, mx = min(deltas), max(deltas)
            if mx - mn > 0.004 and (mx / max(mn, 1e-6)) > 1.08:
                is_vfr = True

    pts_by_n = {n: pt for (n, pt) in all_entries}
    out_files = sorted(tmp_dir.glob('sel_*.png'))
    if len(out_files) != len(uniq):
        return [], is_vfr, f'requested {len(uniq)} frame(s) ({uniq}) but video only yielded {len(out_files)}'

    picked = []
    for idx_in_out, frame_n in enumerate(uniq):
        picked.append({
            'png': out_files[idx_in_out],
            'frame_number': frame_n,
            'pts_time': pts_by_n.get(frame_n),
        })
    return picked, is_vfr, None


def probe_video_vfr_quick(ffmpeg_exe, video_path):
    """Inspect up to first 30 decoded frame PTS intervals (no pixel output) to detect VFR."""
    cmd = [
        ffmpeg_exe, '-hide_banner',
        '-i', str(video_path),
        '-vf', 'showinfo',
        '-frames:v', '30',
        '-f', 'null', '-',
    ]
    try:
        r = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding='utf-8',
            errors='replace',
            timeout=10,
        )
        entries = parse_showinfo_entries(r.stderr)
        if len(entries) >= 4:
            deltas = [
                entries[k][1] - entries[k - 1][1]
                for k in range(1, len(entries))
                if entries[k][1] > entries[k - 1][1]
            ]
            if deltas:
                mn, mx = min(deltas), max(deltas)
                if mx - mn > 0.004 and (mx / max(mn, 1e-6)) > 1.08:
                    return True
    except Exception:
        pass
    return False


def parse_frame_number(filename):
    stem = Path(filename).stem
    m = re.search(r'(\d+)$', stem)
    return int(m.group(1)) if m else None


def list_sequence_files(dir_path):
    items = []
    for p in Path(dir_path).iterdir():
        if not p.is_file() or p.name.startswith('.'):
            continue
        if p.suffix.lower() in IMAGE_EXTS:
            items.append((parse_frame_number(p.name), p.name, p))
    # Sort numerically when frame numbers exist, otherwise by name
    items.sort(key=lambda t: (0 if t[0] is not None else 1, t[0] if t[0] is not None else 0, t[1]))
    return items


def make_checkerboard(w, h, tile=16):
    from PIL import Image  # type: ignore
    import numpy as np  # type: ignore
    yy, xx = np.indices((h, w))
    mask = ((xx // tile) + (yy // tile)) % 2 == 0
    arr = np.empty((h, w, 3), dtype=np.uint8)
    arr[mask] = (43, 45, 48)
    arr[~mask] = (58, 61, 66)
    return Image.fromarray(arr, mode='RGB')


def render_cell_image(src_img, cell_w, cell_h):
    from PIL import Image  # type: ignore
    has_alpha = 'A' in src_img.getbands() or (src_img.mode == 'P' and 'transparency' in src_img.info)
    if has_alpha:
        rgba = src_img.convert('RGBA')
        if rgba.size != (cell_w, cell_h):
            rgba = rgba.resize((cell_w, cell_h), Image.Resampling.LANCZOS)
        bg = make_checkerboard(cell_w, cell_h).convert('RGBA')
        comp = Image.alpha_composite(bg, rgba).convert('RGB')
        return comp, True
    rgb = src_img.convert('RGB')
    if rgb.size != (cell_w, cell_h):
        rgb = rgb.resize((cell_w, cell_h), Image.Resampling.LANCZOS)
    return rgb, False


def measure_text_size(draw, text, font):
    bbox = draw.textbbox((0, 0), text, font=font)
    return (bbox[2] - bbox[0]), (bbox[3] - bbox[1])


def layout_header_text(draw, tokens, max_w):
    """Fit header metadata tokens into max_w by shrinking font and/or wrapping on ' | '."""
    from PIL import ImageFont  # type: ignore

    sep = ' | '
    full_line = sep.join(tokens)
    for size in (20, 17, 15):
        font = ImageFont.load_default(size=size)
        w, h = measure_text_size(draw, full_line, font)
        if w <= max_w:
            return font, [full_line], max(h + 6, size + 6), size

    # Wrap cleanly across multiple lines at token boundaries
    chosen_size = 15 if max_w >= 460 else 13
    for size in (chosen_size, 13, 12, 11, 10):
        font = ImageFont.load_default(size=size)
        lines = []
        cur = ''
        all_fit = True
        for tok in tokens:
            cand = tok if not cur else (cur + sep + tok)
            cw, _ = measure_text_size(draw, cand, font)
            if cw <= max_w:
                cur = cand
            else:
                if cur:
                    lines.append(cur)
                tw, _ = measure_text_size(draw, tok, font)
                if tw > max_w:
                    all_fit = False
                cur = tok
        if cur:
            lines.append(cur)
        if all_fit or size == 10:
            _, lh = measure_text_size(draw, 'Ag', font)
            return font, lines, max(lh + 5, size + 5), size

    font = ImageFont.load_default(size=10)
    return font, [full_line], 16, 10


def fit_label_font(draw, text, max_w):
    from PIL import ImageFont  # type: ignore
    for size in (18, 16, 14, 12, 11, 10):
        font = ImageFont.load_default(size=size)
        w, h = measure_text_size(draw, text, font)
        if w <= max_w:
            return font, h
    font = ImageFont.load_default(size=10)
    _, h = measure_text_size(draw, text, font)
    return font, h


def build_sheet_pages(cells, source_meta, time_level, pick_rule, args, out_path):
    """Compose one or more PNG contact sheets into temp files WITHOUT overwriting existing
    outputs yet; returns (layout, sheet_records, frame_records, written_temps) so the caller
    can validate/write --json first and commit atomically or roll back cleanly."""
    from PIL import Image, ImageDraw  # type: ignore

    src_w = source_meta['width']
    src_h = source_meta['height']
    min_ratio = args.min_cell_ratio
    min_cell_w = int(math.ceil(src_w * min_ratio))
    cell_w = src_w if src_w <= 640 else min(src_w, max(min_cell_w, 1))
    cell_h = max(1, int(round(src_h * (cell_w / float(src_w)))))
    actual_ratio = round(cell_w / float(src_w), 4)

    max_sheet_w = max(cell_w, args.max_sheet_width)
    eff_cols = min(max(1, args.cols), max(1, max_sheet_w // cell_w))
    eff_per_page = max(1, args.max_cells_per_page)

    pages = [cells[i:i + eff_per_page] for i in range(0, len(cells), eff_per_page)]
    page_count = len(pages)

    label_h = 30
    pad = 8

    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    stem = out_path.stem
    ext = out_path.suffix or '.png'

    written_temps = []
    sheet_records = []
    frame_records = []
    first_header_lines = []
    first_header_h = 0
    first_header_font_size = 20

    probe_img = Image.new('RGB', (16, 16), (0, 0, 0))
    probe_draw = ImageDraw.Draw(probe_img)

    try:
        global_idx = 0
        for p_idx, page_cells in enumerate(pages, start=1):
            n_cells = len(page_cells)
            cols_this = min(eff_cols, n_cells)
            rows_this = int(math.ceil(n_cells / float(cols_this)))

            sheet_w = cols_this * cell_w + (cols_this + 1) * pad

            dur_str = f"{source_meta['duration_sec']:.2f}s" if source_meta['duration_sec'] is not None else 'n/a'
            fps_str = f"{source_meta['fps']:.2f}" if source_meta['fps'] is not None else 'n/a'
            vfr_tag = ' VFR' if source_meta.get('is_vfr') else ''
            hdr_tokens = [
                'VQA SHEET',
                f'{src_w}x{src_h}',
                f'dur={dur_str}',
                f'fps={fps_str}{vfr_tag}',
                f'cell={cell_w}x{cell_h} ({int(round(actual_ratio * 100))}%)',
                f"pick={pick_rule['strategy']}({pick_rule['actual_count']})",
            ]
            if time_level == 'relative':
                hdr_tokens.append('TIME=REL')
            elif time_level == 'frame_only':
                hdr_tokens.append('TIME=FRAME_ONLY')
            hdr_tokens.append(f'p{p_idx}/{page_count}')

            font_hdr, hdr_lines, line_step, hdr_font_size = layout_header_text(probe_draw, hdr_tokens, max(120, sheet_w - 2 * pad))
            header_h = 16 + len(hdr_lines) * line_step
            if p_idx == 1:
                first_header_lines = hdr_lines
                first_header_h = header_h
                first_header_font_size = hdr_font_size

            sheet_h = header_h + rows_this * (label_h + cell_h) + (rows_this + 1) * pad

            canvas = Image.new('RGB', (sheet_w, sheet_h), (24, 26, 30))
            draw = ImageDraw.Draw(canvas)

            draw.rectangle([0, 0, sheet_w, header_h], fill=(16, 18, 22))
            for li, ltxt in enumerate(hdr_lines):
                draw.text((pad, 8 + li * line_step), ltxt, font=font_hdr, fill=(235, 238, 244))

            for local_i, cell in enumerate(page_cells):
                col = local_i % cols_this
                row = local_i // cols_this
                x0 = pad + col * (cell_w + pad)
                y0 = header_h + pad + row * (label_h + cell_h + pad)

                draw.rectangle([x0, y0, x0 + cell_w, y0 + label_h], fill=(38, 42, 49))
                lbl = cell['label']
                if cell.get('has_alpha'):
                    lbl = lbl + '  [RGBA]'
                font_lbl, lbl_text_h = fit_label_font(draw, lbl, max(60, cell_w - 16))
                lbl_y = y0 + max(2, (label_h - lbl_text_h) // 2 - 1)
                draw.text((x0 + 8, lbl_y), lbl, font=font_lbl, fill=(245, 247, 250))
                canvas.paste(cell['image'], (x0, y0 + label_h))

                frame_records.append({
                    'index_in_sheet': global_idx,
                    'page': p_idx,
                    'frame_number': cell['frame_number'],
                    'time_sec': cell['time_sec'],
                    'rel_time_sec': cell['rel_time_sec'],
                    'timecode': cell['timecode'],
                    'label': cell['label'],
                    'source_file': cell.get('source_file'),
                })
                global_idx += 1

            target_file = out_path if page_count == 1 else (out_path.parent / f'{stem}_p{p_idx:02d}{ext}')
            if target_file.exists() and target_file.is_dir():
                raise IsADirectoryError(f'--out target is an existing directory: {target_file}')
            tmp_file = target_file.parent / f'.{target_file.name}.{os.getpid()}.tmp'
            canvas.save(tmp_file, format='PNG')
            if not tmp_file.is_file() or tmp_file.stat().st_size == 0:
                raise RuntimeError(f'failed to write sheet image: {target_file}')
            written_temps.append((tmp_file, target_file))
            sheet_records.append({
                'page': p_idx,
                'path': str(target_file),
                'width': sheet_w,
                'height': sheet_h,
                'frame_count': n_cells,
            })
    except Exception:
        cleanup_temps(written_temps)
        raise

    layout = {
        'cell_width': cell_w,
        'cell_height': cell_h,
        'cell_width_ratio': actual_ratio,
        'cols': eff_cols,
        'max_cells_per_page': eff_per_page,
        'page_count': page_count,
        'header_height': first_header_h,
        'header_font_size': first_header_font_size,
        'header_lines': first_header_lines,
    }
    return layout, sheet_records, frame_records, written_temps


def cleanup_temps(written_temps):
    for tmp_f, _ in written_temps:
        try:
            if tmp_f.exists():
                tmp_f.unlink()
        except Exception:
            pass


def commit_sheet_and_emit(payload, written_temps, json_out_path):
    """Write --json first (if requested), then atomically commit PNG temps.
    If anything fails, clean all newly created temps while preserving any pre-existing files."""
    if json_out_path:
        ok_j, err_j = write_json_atomic(payload, json_out_path)
        if not ok_j:
            cleanup_temps(written_temps)
            err_payload = dict(payload)
            err_payload.update({
                'ok': False,
                'error_code': 'OUTPUT_WRITE_FAILED',
                'error': err_j,
                'layout': None,
                'sheets': [],
                'frames': [],
            })
            sys.stdout.write(json.dumps(err_payload, ensure_ascii=False, indent=2) + '\n')
            sys.stdout.flush()
            return 3

    committed = []
    try:
        for tmp_f, tgt_f in written_temps:
            os.replace(tmp_f, tgt_f)
            committed.append(tgt_f)
    except Exception as e:
        cleanup_temps(written_temps)
        err_payload = dict(payload)
        err_payload.update({
            'ok': False,
            'error_code': 'OUTPUT_WRITE_FAILED',
            'error': f'failed to commit sheet output: {e}',
            'layout': None,
            'sheets': [],
            'frames': [],
        })
        sys.stdout.write(json.dumps(err_payload, ensure_ascii=False, indent=2) + '\n')
        sys.stdout.flush()
        return 3

    sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + '\n')
    sys.stdout.flush()
    return 0


def fail_sheet(args, code, error_code, msg, input_kind=None, source_meta=None, time_level=None, t0=None, extra=None):
    payload = {
        'schema': 'vqa.sheet.v1',
        'ok': False,
        'error_code': error_code,
        'error': msg,
        'warnings': [],
        'mode': args.mode,
        'input': {'path': str(args.input), 'kind': input_kind},
        'source': source_meta,
        'time_level': time_level,
        'pick_rule': None,
        'layout': None,
        'sheets': [],
        'frames': [],
        'elapsed_ms': int(round((time.perf_counter() - t0) * 1000)) if t0 else 0,
    }
    if extra:
        payload.update(extra)
    ok_emit = emit_json(payload, args.json)
    return code if ok_emit else 3


def pick_indices_uniform(total, count):
    if total <= 0:
        return []
    if count <= 1 or total == 1:
        return [0]
    if count >= total:
        return list(range(total))
    out = []
    for i in range(count):
        idx = int(round(i * (total - 1) / float(count - 1)))
        if idx not in out:
            out.append(idx)
    return out


def cmd_sheet(args):
    t0 = time.perf_counter()

    # Check Pillow + NumPy first
    try:
        from PIL import Image  # type: ignore
        import numpy as np  # type: ignore  # noqa: F401
    except Exception as e:
        return fail_sheet(args, 3, 'MISSING_DEPENDENCY', f'Pillow/NumPy unavailable: {e}', t0=t0)

    if args.mode == 'audit' and args.min_cell_ratio < 0.5:
        return fail_sheet(
            args, 2, 'INVALID_ARGS',
            f'audit mode forbids --min-cell-ratio < 0.5 (got {args.min_cell_ratio}); use >= 0.5 or pagination',
            t0=t0,
        )
    if args.min_cell_ratio <= 0 or args.min_cell_ratio > 1.0:
        return fail_sheet(args, 2, 'INVALID_ARGS', '--min-cell-ratio must be in (0, 1.0]', t0=t0)
    if args.count < 1:
        return fail_sheet(args, 2, 'INVALID_ARGS', '--count must be >= 1', t0=t0)
    if args.fps is not None and args.fps <= 0:
        return fail_sheet(args, 2, 'INVALID_ARGS', '--fps must be > 0', t0=t0)

    # Pre-validate output paths BEFORE decoding or writing anything so a bad --out/--json
    # fails immediately with exit 3 and NEVER touches pre-existing files or leaves tmp files.
    out_err = validate_output_file_path(args.out, '--out')
    if out_err:
        return fail_sheet(args, 3, 'OUTPUT_WRITE_FAILED', out_err, t0=t0)
    if args.json:
        json_err = validate_output_file_path(args.json, '--json')
        if json_err:
            # Emit directly to stdout (do NOT try writing to broken --json path)
            payload = {
                'schema': 'vqa.sheet.v1',
                'ok': False,
                'error_code': 'OUTPUT_WRITE_FAILED',
                'error': json_err,
                'warnings': [],
                'mode': args.mode,
                'input': {'path': str(args.input), 'kind': None},
                'source': None,
                'time_level': None,
                'pick_rule': None,
                'layout': None,
                'sheets': [],
                'frames': [],
                'elapsed_ms': int(round((time.perf_counter() - t0) * 1000)),
            }
            emit_json(payload, None)
            return 3

    in_path = Path(args.input)
    if not in_path.exists():
        return fail_sheet(args, 2, 'INPUT_NOT_FOUND', f'input not found: {in_path}', t0=t0)

    warnings = []

    # ======================= VIDEO INPUT =======================
    if in_path.is_file():
        if in_path.suffix.lower() not in VIDEO_EXTS:
            return fail_sheet(
                args, 2, 'UNSUPPORTED_INPUT',
                f'unsupported file type {in_path.suffix}; pass a video file or an image sequence directory',
                input_kind='video', t0=t0,
            )
        if in_path.stat().st_size == 0:
            return fail_sheet(args, 3, 'DECODE_FAILED', 'input video file is 0 bytes', input_kind='video', t0=t0)

        ffmpeg_exe = find_ffmpeg()
        if not ffmpeg_exe:
            return fail_sheet(args, 3, 'MISSING_FFMPEG', 'ffmpeg not found (run `vqa selfcheck` for details)', input_kind='video', t0=t0)

        meta, hdr_err = parse_ffmpeg_header(ffmpeg_exe, in_path)
        if hdr_err or not meta:
            return fail_sheet(args, 3, 'DECODE_FAILED', f'cannot parse video metadata: {hdr_err}', input_kind='video', t0=t0)

        if args.mode == 'audit' and (meta['duration_sec'] is None or meta['duration_sec'] <= 0):
            return fail_sheet(
                args, 1, 'INCOMPLETE_AUDIT_METADATA',
                'video header lacks valid duration; audit mode refuses to guess duration from sample frames',
                input_kind='video', source_meta=meta, time_level='absolute', t0=t0,
            )

        if not meta['is_vfr']:
            meta['is_vfr'] = probe_video_vfr_quick(ffmpeg_exe, in_path)

        wd = select_work_dir(explicit_work_dir=args.work_dir, out_path=args.out)
        if not wd['ok']:
            return fail_sheet(
                args, 3, 'WORK_DIR_UNWRITABLE', wd['error'],
                input_kind='video', source_meta=meta, time_level='absolute', t0=t0,
                extra={'work_dir_attempts': wd.get('attempts', [])},
            )

        dur = meta['duration_sec']
        try:
            tmp_dir = make_session_subdir(wd['path'])
        except OSError as e:
            eno = f' [Errno {e.errno}]' if getattr(e, 'errno', None) is not None else ''
            return fail_sheet(
                args, 3, 'WORK_DIR_UNWRITABLE',
                f"failed to create session directory under {wd['path']}: {type(e).__name__}{eno}: {e}",
                input_kind='video', source_meta=meta, time_level='absolute', t0=t0,
                extra={'work_dir_attempts': wd.get('attempts', [])},
            )
        cells = []
        try:
            if args.pick == 'frames':
                if not args.frames:
                    return fail_sheet(args, 2, 'INVALID_ARGS', '--pick frames requires --frames <0,24,...>', input_kind='video', source_meta=meta, t0=t0)
                try:
                    req_frames = [int(x.strip()) for x in args.frames.split(',') if x.strip() != '']
                except ValueError:
                    return fail_sheet(args, 2, 'INVALID_ARGS', 'invalid --frames list; use comma-separated integers', input_kind='video', source_meta=meta, t0=t0)
                picked, vfr_det, sel_err = detect_video_vfr_and_select_frames(ffmpeg_exe, in_path, req_frames, tmp_dir)
                if sel_err or not picked:
                    return fail_sheet(args, 3, 'DECODE_FAILED', sel_err or 'frame selection returned 0 frames', input_kind='video', source_meta=meta, t0=t0)
                if vfr_det:
                    meta['is_vfr'] = True
                for item in picked:
                    with Image.open(item['png']) as im_check:
                        im_check.verify()
                    with Image.open(item['png']) as im:
                        im.load()
                        pts = item['pts_time']
                        fn = item['frame_number']
                        t_str = f't={pts:.2f}s' if pts is not None else 't=n/a'
                        cell_w = meta['width'] if meta['width'] <= 640 else int(math.ceil(meta['width'] * args.min_cell_ratio))
                        cell_h = max(1, int(round(meta['height'] * (cell_w / float(meta['width'])))))
                        rendered, has_alpha = render_cell_image(im, cell_w, cell_h)
                        cells.append({
                            'image': rendered,
                            'has_alpha': has_alpha,
                            'frame_number': fn,
                            'time_sec': round(pts, 4) if pts is not None else None,
                            'rel_time_sec': round(pts, 4) if pts is not None else None,
                            'timecode': fmt_timecode(pts),
                            'label': f'F{fn:04d}  {t_str}',
                            'source_file': None,
                        })
                pick_rule = {
                    'strategy': 'frames',
                    'requested_count': len(req_frames),
                    'actual_count': len(cells),
                    'params': {'frames': req_frames},
                }
            else:
                if args.pick == 'times':
                    if not args.times:
                        return fail_sheet(args, 2, 'INVALID_ARGS', '--pick times requires --times <0.0,12.5,...>', input_kind='video', source_meta=meta, t0=t0)
                    try:
                        targets = [float(x.strip()) for x in args.times.split(',') if x.strip() != '']
                    except ValueError:
                        return fail_sheet(args, 2, 'INVALID_ARGS', 'invalid --times list; use comma-separated numbers', input_kind='video', source_meta=meta, t0=t0)
                    pick_params = {'times': targets}
                elif args.pick == 'first-mid-last':
                    if dur is None or dur <= 0:
                        return fail_sheet(args, 1, 'INCOMPLETE_AUDIT_METADATA', 'cannot compute first-mid-last without duration', input_kind='video', source_meta=meta, t0=t0)
                    targets = [0.0, dur * 0.5, dur]
                    pick_params = {'count': 3}
                else:
                    if dur is None or dur <= 0:
                        return fail_sheet(args, 1, 'INCOMPLETE_AUDIT_METADATA', 'cannot compute uniform timestamps without duration', input_kind='video', source_meta=meta, t0=t0)
                    cnt = args.count
                    if cnt == 1:
                        targets = [0.0]
                    else:
                        targets = [dur * i / float(cnt - 1) for i in range(cnt)]
                    pick_params = {'count': cnt}

                cell_w = meta['width'] if meta['width'] <= 640 else int(math.ceil(meta['width'] * args.min_cell_ratio))
                cell_h = max(1, int(round(meta['height'] * (cell_w / float(meta['width'])))))

                for idx, t_req in enumerate(targets):
                    is_tail = (dur is not None and t_req >= max(0.0, dur - 0.08) and idx == len(targets) - 1 and len(targets) > 1)
                    out_png = tmp_dir / f't_{idx:04d}.png'
                    real_pts, dec_err = extract_video_frame_at(ffmpeg_exe, in_path, t_req, out_png, is_tail=is_tail, duration_sec=dur)
                    if dec_err or real_pts is None:
                        return fail_sheet(
                            args, 3, 'DECODE_FAILED',
                            f'failed to extract frame #{idx} at t={t_req:.3f}s: {dec_err}',
                            input_kind='video', source_meta=meta, time_level='absolute', t0=t0,
                        )
                    with Image.open(out_png) as im_chk:
                        im_chk.verify()
                    with Image.open(out_png) as im:
                        im.load()
                        rendered, has_alpha = render_cell_image(im, cell_w, cell_h)

                    # For VFR, do not fabricate a CFR frame index; label true PTS clearly
                    fn = None if meta['is_vfr'] else (int(round(real_pts * meta['fps'])) if meta['fps'] else None)
                    lbl = f'F{fn:04d}  t={real_pts:.2f}s' if fn is not None else f't={real_pts:.2f}s (VFR)'
                    cells.append({
                        'image': rendered,
                        'has_alpha': has_alpha,
                        'frame_number': fn,
                        'time_sec': round(real_pts, 4),
                        'rel_time_sec': round(real_pts, 4),
                        'timecode': fmt_timecode(real_pts),
                        'label': lbl,
                        'source_file': None,
                    })
                pick_rule = {
                    'strategy': args.pick,
                    'requested_count': len(targets),
                    'actual_count': len(cells),
                    'params': pick_params,
                }

            layout, sheet_records, frame_records, written_temps = build_sheet_pages(
                cells, meta, 'absolute', pick_rule, args, args.out,
            )
        except Exception as e:
            return fail_sheet(args, 3, 'OUTPUT_WRITE_FAILED', f'failed to render/write sheet: {e}', input_kind='video', source_meta=meta, time_level='absolute', t0=t0)
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            if wd.get('created_root') and wd.get('path'):
                try:
                    Path(wd['path']).rmdir()
                except Exception:
                    pass

        source_out = {
            'width': meta['width'],
            'height': meta['height'],
            'duration_sec': meta['duration_sec'],
            'fps': meta['fps'],
            'is_vfr': meta['is_vfr'],
            'total_frames': meta['total_frames'],
            'metadata_source': meta['metadata_source'],
        }
        payload = {
            'schema': 'vqa.sheet.v1',
            'ok': True,
            'error_code': None,
            'error': None,
            'warnings': warnings,
            'mode': args.mode,
            'work_dir': wd['path'],
            'input': {'path': str(in_path), 'kind': 'video'},
            'source': source_out,
            'time_level': 'absolute',
            'pick_rule': pick_rule,
            'layout': layout,
            'sheets': sheet_records,
            'frames': frame_records,
            'elapsed_ms': int(round((time.perf_counter() - t0) * 1000)),
        }
        return commit_sheet_and_emit(payload, written_temps, args.json)

    # ======================= IMAGE SEQUENCE DIRECTORY =======================
    if in_path.is_dir():
        seq_items = list_sequence_files(in_path)
        if not seq_items:
            return fail_sheet(args, 2, 'EMPTY_INPUT', f'no supported image files found in {in_path}', input_kind='sequence', t0=t0)

        # Read authoritative dimensions from first image
        first_file = seq_items[0][2]
        try:
            with Image.open(first_file) as im0_chk:
                im0_chk.verify()
            with Image.open(first_file) as im0:
                im0.load()
                src_w, src_h = im0.size
        except Exception as e:
            return fail_sheet(args, 3, 'DECODE_FAILED', f'cannot decode first sequence frame {first_file.name}: {e}', input_kind='sequence', t0=t0)

        # Three-tier time level (strictly no default fps guessing)
        has_fps = args.fps is not None
        has_origin = (args.start_frame is not None) or (args.start_time_sec is not None)
        if has_fps and has_origin:
            time_level = 'absolute'
        elif has_fps:
            time_level = 'relative'
            warnings.append('时间是序列内相对时间，不是原片时间')
        else:
            time_level = 'frame_only'

        first_num = seq_items[0][0]
        last_num = seq_items[-1][0]
        if has_fps:
            if first_num is not None and last_num is not None and last_num >= first_num:
                span_frames = (last_num - first_num) + 1
            else:
                span_frames = len(seq_items)
            dur_sec = round(span_frames / float(args.fps), 6)
            meta_src = 'manifest_args'
        else:
            dur_sec = None
            meta_src = 'none'

        source_out = {
            'width': src_w,
            'height': src_h,
            'duration_sec': dur_sec,
            'fps': round(float(args.fps), 6) if has_fps else None,
            'is_vfr': False,
            'total_frames': len(seq_items),
            'metadata_source': meta_src,
        }

        if args.mode == 'audit' and time_level == 'frame_only':
            return fail_sheet(
                args, 1, 'INCOMPLETE_AUDIT_METADATA',
                'PNG sequence in audit mode lacks --fps (time_level=frame_only); pass --fps (plus --start-frame/--start-time-sec for absolute time) or use --mode preview',
                input_kind='sequence', source_meta=source_out, time_level='frame_only', t0=t0,
            )

        # Select sequence frames
        if args.pick == 'frames':
            if not args.frames:
                return fail_sheet(args, 2, 'INVALID_ARGS', '--pick frames requires --frames <0,24,...>', input_kind='sequence', source_meta=source_out, time_level=time_level, t0=t0)
            try:
                req_nums = [int(x.strip()) for x in args.frames.split(',') if x.strip() != '']
            except ValueError:
                return fail_sheet(args, 2, 'INVALID_ARGS', 'invalid --frames list', input_kind='sequence', source_meta=source_out, time_level=time_level, t0=t0)
            by_num = {t[0]: idx for idx, t in enumerate(seq_items) if t[0] is not None}
            chosen_indices = []
            missing_nums = []
            for rn in req_nums:
                if rn in by_num:
                    chosen_indices.append(by_num[rn])
                elif 0 <= rn < len(seq_items) and not by_num:
                    chosen_indices.append(rn)
                else:
                    missing_nums.append(rn)
            if missing_nums:
                return fail_sheet(args, 2, 'FRAME_NOT_FOUND', f'requested frame(s) not found in sequence: {missing_nums}', input_kind='sequence', source_meta=source_out, time_level=time_level, t0=t0)
            pick_params = {'frames': req_nums}
            req_count = len(req_nums)
        elif args.pick == 'times':
            if not has_fps:
                return fail_sheet(args, 2, 'INVALID_ARGS', '--pick times on a sequence requires --fps', input_kind='sequence', source_meta=source_out, time_level=time_level, t0=t0)
            if not args.times:
                return fail_sheet(args, 2, 'INVALID_ARGS', '--pick times requires --times <0.0,1.0,...>', input_kind='sequence', source_meta=source_out, time_level=time_level, t0=t0)
            try:
                req_times = [float(x.strip()) for x in args.times.split(',') if x.strip() != '']
            except ValueError:
                return fail_sheet(args, 2, 'INVALID_ARGS', 'invalid --times list', input_kind='sequence', source_meta=source_out, time_level=time_level, t0=t0)
            # Match closest frame by time
            chosen_indices = []
            for rt in req_times:
                best_i = 0
                best_d = 1e18
                for idx, (fnum, _, _) in enumerate(seq_items):
                    base_fn = args.start_frame if args.start_frame is not None else (first_num if first_num is not None else 0)
                    base_t = args.start_time_sec if args.start_time_sec is not None else 0.0
                    cur_fn = fnum if fnum is not None else idx
                    t_cur = base_t + (cur_fn - base_fn) / float(args.fps)
                    d = abs(t_cur - rt)
                    if d < best_d:
                        best_d = d
                        best_i = idx
                if best_i not in chosen_indices:
                    chosen_indices.append(best_i)
            pick_params = {'times': req_times}
            req_count = len(req_times)
        elif args.pick == 'first-mid-last':
            chosen_indices = pick_indices_uniform(len(seq_items), 3)
            pick_params = {'count': 3}
            req_count = 3
        else:
            chosen_indices = pick_indices_uniform(len(seq_items), args.count)
            pick_params = {'count': args.count}
            req_count = args.count

        cell_w = src_w if src_w <= 640 else int(math.ceil(src_w * args.min_cell_ratio))
        cell_h = max(1, int(round(src_h * (cell_w / float(src_w)))))

        cells = []
        for idx in chosen_indices:
            fnum, fname, fpath = seq_items[idx]
            try:
                with Image.open(fpath) as im_chk:
                    im_chk.verify()
                with Image.open(fpath) as im:
                    im.load()
                    rendered, has_alpha = render_cell_image(im, cell_w, cell_h)
            except Exception as e:
                return fail_sheet(args, 3, 'DECODE_FAILED', f'corrupt or unreadable image {fname}: {e}', input_kind='sequence', source_meta=source_out, time_level=time_level, t0=t0)

            disp_fn = fnum if fnum is not None else idx
            if time_level == 'absolute':
                base_fn = args.start_frame if args.start_frame is not None else (first_num if first_num is not None else 0)
                base_t = args.start_time_sec if args.start_time_sec is not None else 0.0
                t_abs = round(base_t + (disp_fn - base_fn) / float(args.fps), 4)
                t_rel = round(((disp_fn - (first_num if first_num is not None else 0)) / float(args.fps)), 4)
                lbl = f'F{disp_fn:04d}  t={t_abs:.2f}s'
                tc = fmt_timecode(t_abs)
            elif time_level == 'relative':
                t_abs = None
                t_rel = round(((disp_fn - (first_num if first_num is not None else 0)) / float(args.fps)), 4)
                lbl = f'F{disp_fn:04d}  +{t_rel:.2f}s (rel)'
                tc = fmt_timecode(t_rel)
            else:
                t_abs = None
                t_rel = None
                lbl = f'F{disp_fn:04d}'
                tc = None

            cells.append({
                'image': rendered,
                'has_alpha': has_alpha,
                'frame_number': disp_fn,
                'time_sec': t_abs,
                'rel_time_sec': t_rel,
                'timecode': tc,
                'label': lbl,
                'source_file': fname,
            })

        pick_rule = {
            'strategy': args.pick,
            'requested_count': req_count,
            'actual_count': len(cells),
            'params': pick_params,
        }
        try:
            layout, sheet_records, frame_records, written_temps = build_sheet_pages(
                cells, source_out, time_level, pick_rule, args, args.out,
            )
        except Exception as e:
            return fail_sheet(args, 3, 'OUTPUT_WRITE_FAILED', f'failed to compose contact sheet: {e}', input_kind='sequence', source_meta=source_out, time_level=time_level, t0=t0)

        payload = {
            'schema': 'vqa.sheet.v1',
            'ok': True,
            'error_code': None,
            'error': None,
            'warnings': warnings,
            'mode': args.mode,
            'input': {'path': str(in_path), 'kind': 'sequence'},
            'source': source_out,
            'time_level': time_level,
            'pick_rule': pick_rule,
            'layout': layout,
            'sheets': sheet_records,
            'frames': frame_records,
            'elapsed_ms': int(round((time.perf_counter() - t0) * 1000)),
        }
        return commit_sheet_and_emit(payload, written_temps, args.json)

    return fail_sheet(args, 2, 'INVALID_INPUT', f'unsupported input path: {in_path}', t0=t0)


def fail_board(args, code, error_code, msg, mode='grid', t0=None, extra=None):
    payload = {
        'schema': 'vqa.board.v1',
        'ok': False,
        'error_code': error_code,
        'error': msg,
        'warnings': [],
        'mode': mode,
        'title': getattr(args, 'title', None),
        'layout': None,
        'pages': [],
        'cells': [],
        'elapsed_ms': int(round((time.perf_counter() - t0) * 1000)) if t0 else 0,
    }
    if extra:
        payload.update(extra)
    ok_emit = emit_json(payload, getattr(args, 'json', None))
    return code if ok_emit else 3


def sha256_file(file_path):
    h = hashlib.sha256()
    with open(file_path, 'rb') as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


_CJK_FONT_CACHE = {}


def find_cjk_font_path(bold=False):
    key = 'bold' if bold else 'reg'
    if key in _CJK_FONT_CACHE:
        return _CJK_FONT_CACHE[key]
    env_font = os.environ.get('VQA_FONT', '').strip()
    cands = []
    if env_font:
        cands.append(env_font)
    win_fonts = Path(os.environ.get('WINDIR', 'Windows')) / 'Fonts'
    if bold:
        cands.extend([
            str(win_fonts / 'msyhbd.ttc'),
            str(win_fonts / 'msyhbd.ttf'),
            str(win_fonts / 'msyh.ttc'),
            str(win_fonts / 'msyh.ttf'),
            str(win_fonts / 'simhei.ttf'),
            str(win_fonts / 'simsun.ttc'),
        ])
    else:
        cands.extend([
            str(win_fonts / 'msyh.ttc'),
            str(win_fonts / 'msyh.ttf'),
            str(win_fonts / 'msyhbd.ttc'),
            str(win_fonts / 'simhei.ttf'),
            str(win_fonts / 'simsun.ttc'),
        ])
    chosen = None
    for p in cands:
        if p and os.path.isfile(p):
            chosen = p
            break
    _CJK_FONT_CACHE[key] = chosen
    return chosen


def load_board_font(size, bold=False):
    from PIL import ImageFont  # type: ignore
    fp = find_cjk_font_path(bold=bold)
    if fp:
        try:
            return ImageFont.truetype(fp, size=size), fp
        except Exception:
            pass
    return ImageFont.load_default(size=size), None


def wrap_cjk_text(draw, text, font, max_w, max_lines=2):
    """Wrap single/multi-line label text (CJK + ASCII friendly) to fit within max_w."""
    text = str(text or '').replace('\r\n', '\n').replace('\r', '\n').strip()
    if not text:
        return ['']
    out = []
    paragraphs = text.split('\n')
    for pi, para in enumerate(paragraphs):
        if len(out) >= max_lines:
            break
        cur = ''
        for ch in para:
            cand = cur + ch
            w, _ = measure_text_size(draw, cand, font)
            if w <= max_w or not cur:
                cur = cand
            else:
                out.append(cur)
                if len(out) >= max_lines:
                    cur = ''
                    break
                cur = ch
        if cur and len(out) < max_lines:
            out.append(cur)
        elif cur and len(out) >= max_lines:
            # Truncate last line with ellipsis
            last = out[-1]
            while last:
                tw, _ = measure_text_size(draw, last + '…', font)
                if tw <= max_w:
                    out[-1] = last + '…'
                    break
                last = last[:-1]
            break
        if pi < len(paragraphs) - 1 and len(out) >= max_lines:
            last = out[-1]
            if not last.endswith('…'):
                while last:
                    tw, _ = measure_text_size(draw, last + '…', font)
                    if tw <= max_w:
                        out[-1] = last + '…'
                        break
                    last = last[:-1]
            break
    return out or ['']


def natural_sort_key(path_or_name):
    s = Path(path_or_name).name
    parts = re.split(r'(\d+)', s)
    return [(0, int(p)) if p.isdigit() else (1, p.lower()) for p in parts]


def expand_dir_images(dir_path, pattern=None):
    d = Path(dir_path)
    if not d.is_dir():
        return []
    if pattern:
        matched = [p for p in d.glob(pattern) if p.is_file() and p.suffix.lower() in IMAGE_EXTS and not p.name.startswith('.')]
    else:
        matched = [p for p in d.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTS and not p.name.startswith('.')]
    matched.sort(key=natural_sort_key)
    return matched


def resolve_manifest_file(raw_file, base_dir):
    p = Path(str(raw_file))
    if p.is_absolute():
        return p
    if base_dir is not None:
        cand = (Path(base_dir) / p)
        if cand.exists():
            return cand.resolve()
    return p.resolve()


def parse_manifest_json(manifest_path, is_pair=False):
    mp = Path(manifest_path)
    if not mp.is_file():
        return None, None, f'manifest file not found: {mp}'
    try:
        data = json.loads(mp.read_text(encoding='utf-8-sig'))
    except Exception as e:
        return None, None, f'invalid JSON manifest ({mp}): {e}'

    meta_headers = None
    items_raw = data
    if isinstance(data, dict):
        if isinstance(data.get('headers'), (list, tuple)) and len(data['headers']) >= 2:
            meta_headers = (str(data['headers'][0]), str(data['headers'][1]))
        elif data.get('label_a') or data.get('label_b'):
            meta_headers = (str(data.get('label_a') or 'A'), str(data.get('label_b') or 'B'))
        items_raw = data.get('items') if 'items' in data else data.get('pairs')
    if not isinstance(items_raw, list):
        return None, None, f'manifest must be a JSON array or an object with "items"/"pairs": {mp}'

    base_dir = mp.parent
    entries = []
    if is_pair:
        # Support either pair objects [{a, b, label?, label_a?, label_b?}] or flat even list [{file, label}]
        if items_raw and isinstance(items_raw[0], dict) and (('a' in items_raw[0] and 'b' in items_raw[0]) or ('left' in items_raw[0] and 'right' in items_raw[0])):
            for idx, obj in enumerate(items_raw):
                if not isinstance(obj, dict):
                    return None, None, f'manifest pair #{idx} must be an object'
                fa = obj.get('a') or obj.get('left')
                fb = obj.get('b') or obj.get('right')
                if not fa or not fb:
                    return None, None, f'manifest pair #{idx} missing "a"/"b" file path'
                pa = resolve_manifest_file(fa, base_dir)
                pb = resolve_manifest_file(fb, base_dir)
                shared = str(obj.get('label') or '').strip()
                la = str(obj.get('label_a') or obj.get('left_label') or (shared if shared else pa.stem)).strip()
                lb = str(obj.get('label_b') or obj.get('right_label') or (shared if shared else pb.stem)).strip()
                entries.append({
                    'file': pa,
                    'label': la,
                    'badge': obj.get('badge_a', obj.get('badge')),
                    'side': 'A',
                    'pair_index': idx,
                })
                entries.append({
                    'file': pb,
                    'label': lb,
                    'badge': obj.get('badge_b', obj.get('badge')),
                    'side': 'B',
                    'pair_index': idx,
                })
        else:
            flat = []
            for idx, obj in enumerate(items_raw):
                if isinstance(obj, str):
                    pf = resolve_manifest_file(obj, base_dir)
                    flat.append({'file': pf, 'label': pf.stem, 'badge': None})
                elif isinstance(obj, dict):
                    fp = obj.get('file') or obj.get('path') or obj.get('src')
                    if not fp:
                        return None, None, f'manifest item #{idx} missing "file" field'
                    pf = resolve_manifest_file(fp, base_dir)
                    lbl = str(obj.get('label') if obj.get('label') is not None else pf.stem)
                    flat.append({'file': pf, 'label': lbl, 'badge': obj.get('badge')})
                else:
                    return None, None, f'manifest item #{idx} must be object or string'
            if len(flat) % 2 != 0:
                return None, None, f'--pair mode with flat manifest requires an even number of items (got {len(flat)})'
            for i in range(0, len(flat), 2):
                a, b = flat[i], flat[i + 1]
                entries.append({**a, 'side': 'A', 'pair_index': i // 2})
                entries.append({**b, 'side': 'B', 'pair_index': i // 2})
    else:
        for idx, obj in enumerate(items_raw):
            if isinstance(obj, str):
                pf = resolve_manifest_file(obj, base_dir)
                entries.append({'file': pf, 'label': pf.stem, 'badge': None, 'side': None, 'pair_index': None})
            elif isinstance(obj, dict):
                fp = obj.get('file') or obj.get('path') or obj.get('src')
                if not fp:
                    return None, None, f'manifest item #{idx} missing "file" field'
                pf = resolve_manifest_file(fp, base_dir)
                lbl = str(obj.get('label') if obj.get('label') is not None else pf.stem)
                entries.append({'file': pf, 'label': lbl, 'badge': obj.get('badge'), 'side': None, 'pair_index': None})
            else:
                return None, None, f'manifest item #{idx} must be object or string'

    return entries, meta_headers, None


def resolve_board_entries(args):
    """Collect ordered image entries from positional inputs, --manifest, --dir/--glob, or --dir-a/--dir-b."""
    is_pair = bool(args.pair)
    entries = []
    pair_headers = None

    # 1) --dir-a / --dir-b pair directories
    if args.dir_a or args.dir_b:
        if not (args.dir_a and args.dir_b):
            return None, None, 2, 'INVALID_ARGS', '--dir-a and --dir-b must both be provided'
        is_pair = True
        da, db = Path(args.dir_a), Path(args.dir_b)
        if not da.is_dir():
            return None, None, 2, 'INPUT_NOT_FOUND', f'--dir-a directory not found: {da}'
        if not db.is_dir():
            return None, None, 2, 'INPUT_NOT_FOUND', f'--dir-b directory not found: {db}'
        files_a = expand_dir_images(da, args.glob)
        files_b = expand_dir_images(db, args.glob)
        map_b = {p.name.lower(): p for p in files_b}
        pair_idx = 0
        for pa in files_a:
            pb = map_b.get(pa.name.lower())
            if pb is not None:
                entries.append({'file': pa.resolve(), 'label': pa.stem, 'badge': None, 'side': 'A', 'pair_index': pair_idx})
                entries.append({'file': pb.resolve(), 'label': pb.stem, 'badge': None, 'side': 'B', 'pair_index': pair_idx})
                pair_idx += 1
        if not entries:
            return None, None, 1, 'NO_MATCHING_PAIRS', f'no matching image filenames found between {da} and {db}'
        pair_headers = (args.label_a or da.name, args.label_b or db.name)
        return entries, pair_headers, 0, None, None

    # 2) --manifest (or single positional .json file)
    manifest_path = args.manifest
    pos_inputs = list(args.inputs or [])
    if not manifest_path and len(pos_inputs) == 1 and not args.dir:
        cand = Path(pos_inputs[0])
        if cand.suffix.lower() == '.json' and '::' not in pos_inputs[0]:
            manifest_path = pos_inputs[0]
            pos_inputs = []

    if manifest_path:
        m_entries, m_headers, err = parse_manifest_json(manifest_path, is_pair=is_pair)
        if err:
            return None, None, 2, 'INVALID_MANIFEST', err
        entries.extend(m_entries)
        if m_headers:
            pair_headers = m_headers

    # 3) --dir + optional --glob
    if args.dir:
        d = Path(args.dir)
        if not d.is_dir():
            return None, None, 2, 'INPUT_NOT_FOUND', f'--dir directory not found: {d}'
        for p in expand_dir_images(d, args.glob):
            entries.append({'file': p.resolve(), 'label': p.stem, 'badge': None, 'side': None, 'pair_index': None})

    # 4) Positional inputs: file paths (optionally "path::label"), directories, or glob patterns
    for raw in pos_inputs:
        explicit_label = None
        raw_path = raw
        if '::' in raw and not os.path.exists(raw):
            parts = raw.split('::', 1)
            raw_path, explicit_label = parts[0], parts[1]

        if any(ch in raw_path for ch in ('*', '?', '[')):
            matched = [Path(x) for x in glob.glob(raw_path)]
            matched = [p for p in matched if p.is_file() and p.suffix.lower() in IMAGE_EXTS]
            matched.sort(key=natural_sort_key)
            if not matched:
                return None, None, 2, 'INPUT_NOT_FOUND', f'glob pattern matched no images: {raw_path}'
            for p in matched:
                entries.append({'file': p.resolve(), 'label': explicit_label if explicit_label is not None else p.stem, 'badge': None, 'side': None, 'pair_index': None})
            continue

        p = Path(raw_path)
        if p.is_dir():
            imgs = expand_dir_images(p, args.glob)
            if not imgs:
                return None, None, 2, 'EMPTY_INPUT', f'no supported image files found in directory: {p}'
            for img_p in imgs:
                entries.append({'file': img_p.resolve(), 'label': img_p.stem, 'badge': None, 'side': None, 'pair_index': None})
        elif p.is_file():
            if p.suffix.lower() not in IMAGE_EXTS:
                return None, None, 2, 'UNSUPPORTED_INPUT', f'unsupported image format: {p}'
            entries.append({'file': p.resolve(), 'label': explicit_label if explicit_label is not None else p.stem, 'badge': None, 'side': None, 'pair_index': None})
        else:
            return None, None, 2, 'INPUT_NOT_FOUND', f'input path not found: {p}'

    if not entries:
        return None, None, 2, 'EMPTY_INPUT', 'no input images provided (pass image paths, a directory, --manifest, or --dir-a/--dir-b)'

    # Apply optional --labels override (comma-separated)
    if args.labels:
        custom_labels = [x.strip() for x in args.labels.split(',')]
        for i, lbl in enumerate(custom_labels):
            if i < len(entries) and lbl != '':
                entries[i]['label'] = lbl

    # Finalize pair sides if --pair was enabled from flat inputs
    if is_pair:
        if len(entries) % 2 != 0:
            return None, None, 2, 'INVALID_PAIR_COUNT', f'--pair requires an even number of images (got {len(entries)})'
        for i in range(0, len(entries), 2):
            if entries[i]['side'] is None:
                entries[i]['side'] = 'A'
                entries[i]['pair_index'] = i // 2
            if entries[i + 1]['side'] is None:
                entries[i + 1]['side'] = 'B'
                entries[i + 1]['pair_index'] = i // 2
        if args.label_a or args.label_b:
            pair_headers = (args.label_a or (pair_headers[0] if pair_headers else 'A'),
                            args.label_b or (pair_headers[1] if pair_headers else 'B'))
        elif not pair_headers:
            pair_headers = ('A', 'B')

    return entries, pair_headers, 0, None, None


def render_board_cell_image(src_img, box_w, box_h):
    """Fit src_img into (box_w, box_h) preserving aspect ratio (no stretching).
    Transparent images are composited over checkerboard."""
    from PIL import Image  # type: ignore

    sw, sh = src_img.size
    scale = min(box_w / float(max(1, sw)), box_h / float(max(1, sh)))
    rw = max(1, int(round(sw * scale)))
    rh = max(1, int(round(sh * scale)))
    rendered, has_alpha = render_cell_image(src_img, rw, rh)
    if rw == box_w and rh == box_h:
        return rendered, has_alpha, rw, rh
    cell_bg = Image.new('RGB', (box_w, box_h), (30, 33, 39))
    ox = (box_w - rw) // 2
    oy = (box_h - rh) // 2
    cell_bg.paste(rendered, (ox, oy))
    return cell_bg, has_alpha, rw, rh


def build_board_pages(loaded_items, pair_headers, args, out_path):
    """Compose one or more PNG/JPG review boards into temp files for atomic commit."""
    from PIL import Image, ImageDraw  # type: ignore

    is_pair = bool(args.pair or (args.dir_a and args.dir_b))
    mode = 'pair' if is_pair else 'grid'
    warnings = []

    # Determine cell_w: explicit --cell-width or default >= 50% of representative source width (same rule as sheet)
    widths = sorted(it['src_w'] for it in loaded_items)
    ref_w = widths[len(widths) // 2]  # median width prevents one tiny icon or one huge poster from skewing all cells
    max_src_w = widths[-1]
    min_ratio = args.min_cell_ratio

    if args.cell_width is not None:
        cell_w = int(args.cell_width)
        too_small = [it['label'] for it in loaded_items if it['src_w'] > 640 and (cell_w / float(it['src_w'])) < 0.5]
        if too_small:
            warnings.append(f'--cell-width={cell_w} shrinks {len(too_small)} image(s) below 50% of source width')
    else:
        base_w = ref_w if ref_w <= 640 else int(math.ceil(ref_w * min_ratio))
        # Keep cell_w reasonable against max_board_width
        cell_w = max(120, min(base_w, args.max_board_width - 32))
        if max_src_w > 640 and (cell_w / float(max_src_w)) < 0.5:
            warnings.append(f'mixed image widths ({widths[0]}..{max_src_w}px); default cell_width={cell_w}px based on median width {ref_w}px')

    pad = 12
    max_board_w = max(cell_w + 2 * pad, args.max_board_width)
    if is_pair:
        eff_cols = 2
        if args.cols is not None and args.cols != 2:
            warnings.append('--pair mode forces 2 columns (A | B); ignoring --cols')
    else:
        req_cols = args.cols if args.cols is not None else min(3, len(loaded_items))
        max_cols_by_w = max(1, (max_board_w - pad) // (cell_w + pad))
        eff_cols = min(max(1, req_cols), max_cols_by_w, len(loaded_items))

    # For pair mode, keep pairs together on the same page
    if args.max_cells_per_page is not None:
        eff_per_page = max(2 if is_pair else 1, args.max_cells_per_page)
        if is_pair and eff_per_page % 2 != 0:
            eff_per_page = max(2, eff_per_page - 1)
    else:
        eff_per_page = 12

    # Prepare fonts (msyh preferred)
    title_font, title_font_path = load_board_font(20, bold=True)
    meta_font, _ = load_board_font(14, bold=False)
    col_hdr_font, _ = load_board_font(16, bold=True)
    lbl_font, lbl_font_path = load_board_font(15, bold=False)
    badge_font, _ = load_board_font(13, bold=True)
    font_path_used = lbl_font_path or title_font_path

    probe_img = Image.new('RGB', (16, 16), (0, 0, 0))
    probe_draw = ImageDraw.Draw(probe_img)
    _, lbl_line_h = measure_text_size(probe_draw, '测试Ag', lbl_font)
    lbl_line_step = max(lbl_line_h + 4, 20)

    # Compute target box height per item (clamped to avoid extreme vertical strips breaking rows)
    max_cell_h = int(round(cell_w * 1.5))
    for idx, it in enumerate(loaded_items):
        nat_h = max(1, int(round(it['src_h'] * (cell_w / float(max(1, it['src_w']))))))
        it['_nat_h'] = min(nat_h, max_cell_h)
        # Badge text resolution
        badge_txt = it.get('badge')
        if badge_txt is None:
            if args.badge == 'index':
                badge_txt = f'#{idx + 1:02d}'
            elif args.badge == 'frame':
                fn = parse_frame_number(it['file'].name)
                badge_txt = f'F{fn:04d}' if fn is not None else f'#{idx + 1:02d}'
        it['_badge'] = str(badge_txt).strip() if badge_txt else None
        disp_lbl = it['label'] + (' [RGBA]' if it['has_alpha'] else '')
        it['_lbl_lines'] = wrap_cjk_text(probe_draw, disp_lbl, lbl_font, max(60, cell_w - 16), max_lines=2)
        it['_lbl_h'] = 12 + len(it['_lbl_lines']) * lbl_line_step

    # Group items into rows, then paginate by both eff_per_page and max_board_height
    rows = [loaded_items[i:i + eff_cols] for i in range(0, len(loaded_items), eff_cols)]
    title_h = 46 if args.title else 36
    pair_hdr_h = 34 if is_pair else 0

    pages_rows = []
    cur_rows = []
    cur_cells = 0
    cur_h = title_h + pair_hdr_h + pad
    max_board_h = max(600, args.max_board_height)

    for r in rows:
        row_img_h = max(it['_nat_h'] for it in r)
        row_lbl_h = max(it['_lbl_h'] for it in r)
        row_total_h = row_img_h + row_lbl_h + pad
        if cur_rows and (cur_cells + len(r) > eff_per_page or (cur_h + row_total_h > max_board_h)):
            pages_rows.append(cur_rows)
            cur_rows = []
            cur_cells = 0
            cur_h = title_h + pair_hdr_h + pad
        cur_rows.append((r, row_img_h, row_lbl_h))
        cur_cells += len(r)
        cur_h += row_total_h
    if cur_rows:
        pages_rows.append(cur_rows)

    page_count = len(pages_rows)
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    stem = out_path.stem
    ext = (out_path.suffix or '.png').lower()
    if ext in ('.jpg', '.jpeg'):
        img_format = 'JPEG'
        save_kwargs = {'format': 'JPEG', 'quality': 92, 'subsampling': 0}
    else:
        img_format = 'PNG'
        save_kwargs = {'format': 'PNG'}
        if ext != '.png':
            ext = '.png'

    written_temps = []
    page_records = []
    cell_records = []

    try:
        global_idx = 0
        for p_idx, p_rows in enumerate(pages_rows, start=1):
            cols_this = 2 if is_pair else min(eff_cols, max(len(r) for r, _, _ in p_rows))
            board_w = cols_this * cell_w + (cols_this + 1) * pad
            board_h = title_h + pair_hdr_h + pad + sum(img_h + lbl_h + pad for _, img_h, lbl_h in p_rows)

            canvas = Image.new('RGB', (board_w, board_h), (20, 22, 26))
            draw = ImageDraw.Draw(canvas)

            # Title header bar
            draw.rectangle([0, 0, board_w, title_h], fill=(14, 16, 20))
            draw.line([(0, title_h - 1), (board_w, title_h - 1)], fill=(42, 46, 54), width=1)
            title_txt = args.title if args.title else ('VQA BOARD (A | B)' if is_pair else 'VQA BOARD')
            meta_txt = f'{len(loaded_items)} 图 | cell_w={cell_w}px | p{p_idx}/{page_count}'
            mw, mh = measure_text_size(draw, meta_txt, meta_font)
            mb = draw.textbbox((0, 0), meta_txt, font=meta_font)
            tw_max = max(80, board_w - mw - pad * 3)
            t_lines = wrap_cjk_text(draw, title_txt, title_font, tw_max, max_lines=1)
            tb = draw.textbbox((0, 0), t_lines[0], font=title_font)
            th = tb[3] - tb[1]
            draw.text((pad, (title_h - th) // 2 - tb[1]), t_lines[0], font=title_font, fill=(238, 241, 246))
            draw.text((board_w - pad - mw, (title_h - mh) // 2 - mb[1]), meta_txt, font=meta_font, fill=(156, 163, 175))

            y_cursor = title_h
            if is_pair:
                ha, hb = pair_headers or ('A', 'B')
                draw.rectangle([0, y_cursor, board_w, y_cursor + pair_hdr_h], fill=(28, 32, 39))
                draw.line([(0, y_cursor + pair_hdr_h - 1), (board_w, y_cursor + pair_hdr_h - 1)], fill=(48, 53, 62), width=1)
                for ci, (htxt, accent) in enumerate([(ha, (92, 168, 138)), (hb, (96, 146, 242))]):
                    hx0 = pad + ci * (cell_w + pad)
                    draw.rectangle([hx0, y_cursor + 6, hx0 + 4, y_cursor + pair_hdr_h - 6], fill=accent)
                    h_lines = wrap_cjk_text(draw, htxt, col_hdr_font, max(60, cell_w - 20), max_lines=1)
                    hb_box = draw.textbbox((0, 0), h_lines[0], font=col_hdr_font)
                    hh = hb_box[3] - hb_box[1]
                    draw.text((hx0 + 12, y_cursor + (pair_hdr_h - hh) // 2 - hb_box[1]), h_lines[0], font=col_hdr_font, fill=(232, 236, 244))
                y_cursor += pair_hdr_h

            y_cursor += pad
            page_cell_count = 0
            for r_idx, (row_items, row_img_h, row_lbl_h) in enumerate(p_rows):
                for c_idx, it in enumerate(row_items):
                    x0 = pad + c_idx * (cell_w + pad)
                    y0 = y_cursor
                    cell_total_h = row_img_h + row_lbl_h

                    # Render image fitted into (cell_w, row_img_h)
                    cell_img, _, _, _ = render_board_cell_image(it['pil_img'], cell_w, row_img_h)
                    canvas.paste(cell_img, (x0, y0))

                    # Optional top-left badge
                    if it['_badge']:
                        bb = draw.textbbox((0, 0), it['_badge'], font=badge_font)
                        bw, bh = bb[2] - bb[0], bb[3] - bb[1]
                        bx0, by0 = x0 + 8, y0 + 8
                        pill_w, pill_h = bw + 14, bh + 10
                        bx1, by1 = bx0 + pill_w, by0 + pill_h
                        overlay = Image.new('RGBA', (pill_w, pill_h), (0, 0, 0, 0))
                        od = ImageDraw.Draw(overlay)
                        od.rounded_rectangle([0, 0, pill_w - 1, pill_h - 1], radius=5, fill=(14, 16, 20, 210), outline=(92, 102, 118, 220))
                        od.text((7 - bb[0], (pill_h - bh) // 2 - bb[1]), it['_badge'], font=badge_font, fill=(246, 248, 252, 255))
                        crop = canvas.crop((bx0, by0, bx1, by1)).convert('RGBA')
                        comp = Image.alpha_composite(crop, overlay).convert('RGB')
                        canvas.paste(comp, (bx0, by0))

                    # Bottom label bar
                    ly0 = y0 + row_img_h
                    draw.rectangle([x0, ly0, x0 + cell_w, ly0 + row_lbl_h], fill=(34, 38, 46))
                    text_block_h = len(it['_lbl_lines']) * lbl_line_step
                    ty = ly0 + max(4, (row_lbl_h - text_block_h) // 2)
                    for line in it['_lbl_lines']:
                        lb = draw.textbbox((0, 0), line, font=lbl_font)
                        lh = lb[3] - lb[1]
                        draw.text((x0 + 8, ty + (lbl_line_step - lh) // 2 - lb[1]), line, font=lbl_font, fill=(242, 244, 248))
                        ty += lbl_line_step

                    # Subtle frame border around entire cell
                    draw.rectangle([x0, y0, x0 + cell_w - 1, y0 + cell_total_h - 1], outline=(52, 58, 68), width=1)

                    cell_records.append({
                        'index': global_idx,
                        'page': p_idx,
                        'row': r_idx,
                        'col': c_idx,
                        'side': it['side'],
                        'file': str(it['file']),
                        'label': it['label'],
                        'badge': it['_badge'],
                        'source_width': it['src_w'],
                        'source_height': it['src_h'],
                        'has_alpha': it['has_alpha'],
                        'rect': {'x': x0, 'y': y0, 'w': cell_w, 'h': cell_total_h},
                        'sha256': it['sha256'],
                    })
                    global_idx += 1
                    page_cell_count += 1
                y_cursor += row_img_h + row_lbl_h + pad

            target_file = out_path if page_count == 1 else (out_path.parent / f'{stem}_p{p_idx:02d}{ext}')
            if target_file.exists() and target_file.is_dir():
                raise IsADirectoryError(f'--out target is an existing directory: {target_file}')
            tmp_file = target_file.parent / f'.{target_file.name}.{os.getpid()}.tmp'
            canvas.save(tmp_file, **save_kwargs)
            if not tmp_file.is_file() or tmp_file.stat().st_size == 0:
                raise RuntimeError(f'failed to write board image: {target_file}')
            page_sha = sha256_file(tmp_file)
            written_temps.append((tmp_file, target_file))
            page_records.append({
                'page': p_idx,
                'path': str(target_file),
                'width': board_w,
                'height': board_h,
                'cell_count': page_cell_count,
                'sha256': page_sha,
            })
    except Exception:
        cleanup_temps(written_temps)
        raise

    layout = {
        'cols': eff_cols,
        'cell_width': cell_w,
        'max_cells_per_page': eff_per_page,
        'page_count': page_count,
        'format': img_format,
        'font_path': font_path_used,
        'pair_headers': list(pair_headers) if is_pair and pair_headers else None,
    }
    return layout, page_records, cell_records, written_temps, warnings


def cmd_board(args):
    t0 = time.perf_counter()
    mode = 'pair' if (args.pair or args.dir_a or args.dir_b) else 'grid'

    try:
        from PIL import Image  # type: ignore
        import numpy as np  # type: ignore  # noqa: F401
    except Exception as e:
        return fail_board(args, 3, 'MISSING_DEPENDENCY', f'Pillow/NumPy unavailable: {e}', mode=mode, t0=t0)

    if args.cols is not None and args.cols < 1:
        return fail_board(args, 2, 'INVALID_ARGS', '--cols must be >= 1', mode=mode, t0=t0)
    if args.cell_width is not None and args.cell_width < 32:
        return fail_board(args, 2, 'INVALID_ARGS', '--cell-width must be >= 32', mode=mode, t0=t0)
    if args.min_cell_ratio <= 0 or args.min_cell_ratio > 1.0:
        return fail_board(args, 2, 'INVALID_ARGS', '--min-cell-ratio must be in (0, 1.0]', mode=mode, t0=t0)

    out_err = validate_output_file_path(args.out, '--out')
    if out_err:
        return fail_board(args, 3, 'OUTPUT_WRITE_FAILED', out_err, mode=mode, t0=t0)
    if args.json:
        json_err = validate_output_file_path(args.json, '--json')
        if json_err:
            payload = {
                'schema': 'vqa.board.v1',
                'ok': False,
                'error_code': 'OUTPUT_WRITE_FAILED',
                'error': json_err,
                'warnings': [],
                'mode': mode,
                'title': args.title,
                'layout': None,
                'pages': [],
                'cells': [],
                'elapsed_ms': int(round((time.perf_counter() - t0) * 1000)),
            }
            emit_json(payload, None)
            return 3

    entries, pair_headers, code, err_code, err_msg = resolve_board_entries(args)
    if code != 0:
        return fail_board(args, code, err_code, err_msg, mode=mode, t0=t0)

    # Decode and verify every image before drawing (never emit blank/corrupt cell)
    loaded = []
    for ent in entries:
        fp = ent['file']
        if not fp.is_file():
            return fail_board(args, 2, 'INPUT_NOT_FOUND', f'image file not found: {fp}', mode=mode, t0=t0)
        if fp.stat().st_size == 0:
            return fail_board(args, 3, 'DECODE_FAILED', f'image file is 0 bytes: {fp}', mode=mode, t0=t0)
        try:
            with Image.open(fp) as im_chk:
                im_chk.verify()
            with Image.open(fp) as im:
                im.load()
                sw, sh = im.size
                has_alpha = 'A' in im.getbands() or (im.mode == 'P' and 'transparency' in im.info)
                pil_copy = im.copy()
            f_sha = sha256_file(fp)
        except Exception as e:
            return fail_board(args, 3, 'DECODE_FAILED', f'corrupt or unreadable image {fp}: {e}', mode=mode, t0=t0)
        loaded.append({
            **ent,
            'src_w': sw,
            'src_h': sh,
            'has_alpha': has_alpha,
            'pil_img': pil_copy,
            'sha256': f_sha,
        })

    try:
        layout, page_records, cell_records, written_temps, warnings = build_board_pages(
            loaded, pair_headers, args, args.out,
        )
    except Exception as e:
        return fail_board(args, 3, 'OUTPUT_WRITE_FAILED', f'failed to render/write board: {e}', mode=mode, t0=t0)

    payload = {
        'schema': 'vqa.board.v1',
        'ok': True,
        'error_code': None,
        'error': None,
        'warnings': warnings,
        'mode': mode,
        'title': args.title,
        'layout': layout,
        'pages': page_records,
        'cells': cell_records,
        'elapsed_ms': int(round((time.perf_counter() - t0) * 1000)),
    }
    if args.json:
        ok_j, err_j = write_json_atomic(payload, args.json)
        if not ok_j:
            cleanup_temps(written_temps)
            return fail_board(args, 3, 'OUTPUT_WRITE_FAILED', err_j, mode=mode, t0=t0)

    try:
        for tmp_f, tgt_f in written_temps:
            os.replace(tmp_f, tgt_f)
    except Exception as e:
        cleanup_temps(written_temps)
        return fail_board(args, 3, 'OUTPUT_WRITE_FAILED', f'failed to commit board output: {e}', mode=mode, t0=t0)

    sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + '\n')
    sys.stdout.flush()
    return 0


def build_parser():
    p = argparse.ArgumentParser(prog='vqa', add_help=True)
    sub = p.add_subparsers(dest='cmd')

    p_sc = sub.add_parser('selfcheck', help='check Python, Pillow, NumPy, FFmpeg and writable work dir')
    p_sc.add_argument('--require-video', action='store_true', help='exit 3 if ffmpeg is missing')
    p_sc.add_argument('--work-dir', default=None, help='explicit working directory to probe')
    p_sc.add_argument('--json', dest='json', default=None, help='optional path to write JSON report')

    p_sh = sub.add_parser('sheet', help='generate contact sheet PNG(s) + metadata JSON')
    p_sh.add_argument('input', help='video file (.mp4/.mov/...) or image sequence directory')
    p_sh.add_argument('--out', required=True, help='output PNG path (multi-page uses <stem>_p01.png...)')
    p_sh.add_argument('--work-dir', default=None, help='explicit writable working directory for intermediate frames')
    p_sh.add_argument('--json', dest='json', default=None, help='optional path to write JSON report')
    p_sh.add_argument('--mode', choices=['audit', 'preview'], default='audit')
    p_sh.add_argument('--pick', choices=['uniform', 'first-mid-last', 'frames', 'times'], default='uniform')
    p_sh.add_argument('--count', type=int, default=6)
    p_sh.add_argument('--frames', default=None)
    p_sh.add_argument('--times', default=None)
    p_sh.add_argument('--fps', type=float, default=None)
    p_sh.add_argument('--start-frame', type=int, default=None)
    p_sh.add_argument('--start-time-sec', type=float, default=None)
    p_sh.add_argument('--cols', type=int, default=2)
    p_sh.add_argument('--max-cells-per-page', type=int, default=6)
    p_sh.add_argument('--min-cell-ratio', type=float, default=0.5)
    p_sh.add_argument('--max-sheet-width', type=int, default=3840)

    p_bd = sub.add_parser('board', help='compose labeled review board or A/B comparison sheet from loose images')
    p_bd.add_argument('inputs', nargs='*', help='image paths (supports path::label), directory, glob pattern, or manifest .json')
    p_bd.add_argument('--out', required=True, help='output PNG or JPG path (multi-page uses <stem>_p01.<ext>...)')
    p_bd.add_argument('--manifest', default=None, help='JSON manifest [{file, label, badge?}] or pair list [{a, b, label?}]')
    p_bd.add_argument('--dir', default=None, help='input directory containing images')
    p_bd.add_argument('--glob', default=None, help='glob pattern inside directory (e.g. "*.png")')
    p_bd.add_argument('--dir-a', default=None, help='directory A for filename-matched A/B pair board')
    p_bd.add_argument('--dir-b', default=None, help='directory B for filename-matched A/B pair board')
    p_bd.add_argument('--labels', default=None, help='comma-separated labels matching input order')
    p_bd.add_argument('--cols', type=int, default=None, help='grid columns (default: min(3, N); --pair forces 2)')
    p_bd.add_argument('--cell-width', type=int, default=None, help='cell width in px (default: >=50%% of median source width)')
    p_bd.add_argument('--min-cell-ratio', type=float, default=0.5, help='default cell width ratio when --cell-width omitted (default: 0.5)')
    p_bd.add_argument('--title', default=None, help='board title shown in header bar (supports Chinese)')
    p_bd.add_argument('--badge', choices=['none', 'index', 'frame'], default='none', help='optional top-left badge: index (#01) or frame (F0012)')
    p_bd.add_argument('--pair', action='store_true', help='A/B comparison mode (2 columns, one pair per row)')
    p_bd.add_argument('--label-a', default=None, help='column A header name in --pair mode (default: A)')
    p_bd.add_argument('--label-b', default=None, help='column B header name in --pair mode (default: B)')
    p_bd.add_argument('--max-cells-per-page', type=int, default=None, help='max cells per page before pagination (default: 12)')
    p_bd.add_argument('--max-board-width', type=int, default=3840, help='max board width in px (default: 3840)')
    p_bd.add_argument('--max-board-height', type=int, default=4096, help='max board height in px before pagination (default: 4096)')
    p_bd.add_argument('--work-dir', default=None, help='optional working dir (kept for CLI symmetry)')
    p_bd.add_argument('--json', dest='json', default=None, help='optional path to write JSON report')

    return p


def main():
    parser = build_parser()
    try:
        args = parser.parse_args()
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else 2
        if code != 0:
            emit_json({
                'schema': 'vqa.error.v1',
                'ok': False,
                'error_code': 'USAGE_ERROR',
                'error': 'invalid CLI arguments; run `vqa --help`',
                'warnings': [],
            })
            return 2
        return 0

    try:
        if args.cmd == 'selfcheck':
            return cmd_selfcheck(args)
        if args.cmd == 'sheet':
            return cmd_sheet(args)
        if args.cmd == 'board':
            return cmd_board(args)
    except Exception as e:
        schema = 'vqa.selfcheck.v1' if args.cmd == 'selfcheck' else ('vqa.board.v1' if args.cmd == 'board' else 'vqa.sheet.v1')
        emit_json({
            'schema': schema,
            'ok': False,
            'error_code': 'RUNTIME_ERROR',
            'error': str(e),
            'warnings': [],
        })
        return 3

    emit_json({
        'schema': 'vqa.error.v1',
        'ok': False,
        'error_code': 'UNKNOWN_COMMAND',
        'error': f'unknown command: {args.cmd}',
        'warnings': [],
    })
    return 2


if __name__ == '__main__':
    sys.exit(main())
