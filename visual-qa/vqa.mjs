#!/usr/bin/env node
/* ============================================================================
 * vqa.mjs - Thin launcher for Visual QA CLI
 * ----------------------------------------------------------------------------
 * Resolves a real Python runtime with Pillow + NumPy (bypassing the empty
 * WindowsApps python.exe stub) and an FFmpeg binary (from imageio_ffmpeg or
 * PATH), then forwards CLI arguments to vqa_core.py.
 *
 * Exit codes:
 *   0 = ok
 *   1 = audit / business validation failed
 *   2 = usage error or missing input path
 *   3 = decode failure or missing runtime dependency
 * ========================================================================== */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_PY = path.join(__dirname, 'vqa_core.py');

const KNOWN_PYTHONS = [
  process.env.VQA_PYTHON || '',
].filter(Boolean);

const KNOWN_FFMPEGS = [
  process.env.VQA_FFMPEG || '',
].filter(Boolean);

function isWindowsAppsStub(p) {
  return /WindowsApps[\\/]+python/i.test(String(p || ''));
}

function getCliArg(argv, flag) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith(flag + '=')) return argv[i].slice(flag.length + 1);
  }
  return '';
}

function buildWorkDirCandidates(argv) {
  const explicit = getCliArg(argv, '--work-dir').trim();
  const outPath = getCliArg(argv, '--out').trim();
  const raw = [];
  if (explicit) {
    raw.push(path.resolve(explicit));
  } else {
    const envWd = (process.env.VQA_WORK_DIR || '').trim();
    if (envWd) raw.push(path.resolve(envWd));
    raw.push(path.join(__dirname, '.tmp'));
    const home = process.env.USERPROFILE || os.homedir();
    if (home) raw.push(path.join(home, '.vqa-tmp'));
    const sysTmp = process.env.TEMP || process.env.TMP || os.tmpdir();
    if (sysTmp) raw.push(path.resolve(sysTmp));
    if (outPath) {
      try { raw.push(path.join(path.dirname(path.resolve(outPath)), '.vqa-tmp')); } catch { }
    }
  }
  const dedup = [];
  const seen = new Set();
  for (const d of raw) {
    const k = path.normalize(d).toLowerCase();
    if (!seen.has(k)) { seen.add(k); dedup.push(d); }
  }
  return dedup;
}

function findPathCandidates(cmd) {
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', [process.platform === 'win32' ? cmd : cmd.replace(/\.exe$/, '')], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    if (r.status !== 0 || !r.stdout) return [];
    return r.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s);
  } catch {
    return [];
  }
}

function probePython(exe, workDirCandidates) {
  if (!exe) return { exe, usable: false, reason: 'empty_path', detail: 'empty executable path' };
  if (isWindowsAppsStub(exe)) {
    return { exe, usable: false, reason: 'windowsapps_stub', detail: 'WindowsApps empty python stub ignored' };
  }
  if (!fs.existsSync(exe)) {
    return { exe, usable: false, reason: 'not_found', detail: 'executable not found' };
  }
  try {
    const code =
      'import json, os, sys, time\n' +
      'from pathlib import Path\n' +
      'dirs = json.loads(sys.argv[1]) if len(sys.argv) > 1 else []\n' +
      'out = {"ver": sys.version.split()[0], "pil": None, "numpy": None, "imageio_ffmpeg": None, "ffmpeg": None, "write_ok": False, "write_dir": None, "write_attempts": []}\n' +
      'try:\n import PIL; out["pil"] = getattr(PIL, "__version__", "ok")\nexcept Exception: pass\n' +
      'try:\n import numpy; out["numpy"] = getattr(numpy, "__version__", "ok")\nexcept Exception: pass\n' +
      'try:\n import imageio_ffmpeg; out["imageio_ffmpeg"] = getattr(imageio_ffmpeg, "__version__", "ok"); out["ffmpeg"] = imageio_ffmpeg.get_ffmpeg_exe()\nexcept Exception: pass\n' +
      'for d in dirs:\n' +
      ' p = Path(d)\n' +
      ' created = False\n' +
      ' pf = None\n' +
      ' try:\n' +
      '  if p.exists() and not p.is_dir():\n' +
      '   raise NotADirectoryError(f"path exists and is not a directory: {p}")\n' +
      '  if not p.exists():\n' +
      '   p.mkdir(parents=True, exist_ok=True)\n' +
      '   created = True\n' +
      '  pf = p / f".vqa-pyprobe-{os.getpid()}-{int(time.time()*1e6)%1000000}.tmp"\n' +
      '  with open(pf, "wb") as fh:\n' +
      '   fh.write(b"vqa")\n' +
      '   fh.flush()\n' +
      '  pf.unlink()\n' +
      '  pf = None\n' +
      '  if created:\n' +
      '   try: p.rmdir()\n' +
      '   except Exception: pass\n' +
      '  out["write_ok"] = True\n' +
      '  out["write_dir"] = str(p)\n' +
      '  out["write_attempts"].append({"path": str(p), "ok": True, "exception": None, "errno": None, "error": None})\n' +
      '  break\n' +
      ' except Exception as e:\n' +
      '  if pf and pf.exists():\n' +
      '   try: pf.unlink()\n' +
      '   except Exception: pass\n' +
      '  out["write_attempts"].append({"path": str(p), "ok": False, "exception": type(e).__name__, "errno": getattr(e, "errno", None), "error": str(e)})\n' +
      'print(json.dumps(out, ensure_ascii=False))\n';
    const r = spawnSync(exe, ['-c', code, JSON.stringify(workDirCandidates)], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 6000,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });
    if (r.error) {
      return { exe, usable: false, reason: 'spawn_error', detail: String(r.error.message || r.error) };
    }
    if (r.status !== 0 || !r.stdout) {
      const msg = (r.stderr || r.stdout || `exit ${r.status}`).trim().slice(0, 240);
      return { exe, usable: false, reason: 'probe_failed', detail: msg };
    }
    const info = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
    const missingPkgs = [];
    if (!info.pil) missingPkgs.push('Pillow');
    if (!info.numpy) missingPkgs.push('numpy');
    if (missingPkgs.length > 0) {
      return { exe, ...info, usable: false, hasPkgs: false, reason: 'missing_packages', detail: `missing ${missingPkgs.join(', ')}` };
    }
    if (workDirCandidates.length > 0 && !info.write_ok) {
      const summary = (info.write_attempts || [])
        .map((a) => `${a.path}: ${a.exception}${a.errno != null ? ` [Errno ${a.errno}]` : ''}: ${a.error}`)
        .join(' | ');
      return {
        exe,
        ...info,
        usable: false,
        hasPkgs: true,
        reason: 'work_dir_unwritable',
        detail: summary || 'write probe failed in all candidate work dirs',
      };
    }
    return { exe, ...info, usable: true, hasPkgs: true, reason: null, detail: null };
  } catch (e) {
    return { exe, usable: false, reason: 'probe_exception', detail: String(e.message || e) };
  }
}

function resolveRuntime(argv, { probeAll = false } = {}) {
  const workDirCandidates = buildWorkDirCandidates(argv);
  const pyList = [];
  const seen = new Set();
  for (const p of [...KNOWN_PYTHONS, ...findPathCandidates('python.exe'), ...findPathCandidates('python3.exe')]) {
    if (!p) continue;
    const norm = path.normalize(p).toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      pyList.push(p);
    }
  }

  let bestPy = null;
  let fallbackPkgPy = null;
  let fallbackAnyPy = null;
  const skipped = [];

  for (const cand of pyList) {
    const probed = probePython(cand, workDirCandidates);
    if (probed.usable) {
      if (!bestPy) {
        bestPy = probed;
        if (!probeAll) break;
      }
      continue;
    }
    if (probed.hasPkgs && !fallbackPkgPy) fallbackPkgPy = probed;
    if (probed.ver && !fallbackAnyPy) fallbackAnyPy = probed;
    skipped.push({
      path: probed.exe,
      version: probed.ver || null,
      pil: probed.pil || null,
      numpy: probed.numpy || null,
      reason: probed.reason,
      detail: probed.detail,
      ...(probed.write_attempts ? { write_attempts: probed.write_attempts } : {}),
    });
  }
  const chosenPy = bestPy || fallbackPkgPy || fallbackAnyPy;

  const ffList = [
    ...KNOWN_FFMPEGS,
    chosenPy?.ffmpeg || '',
    ...findPathCandidates('ffmpeg.exe'),
  ].filter(Boolean);
  let chosenFfmpeg = null;
  for (const f of ffList) {
    if (fs.existsSync(f)) {
      chosenFfmpeg = f;
      break;
    }
  }

  return { chosenPy, chosenFfmpeg, skipped };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help' || argv[0] === 'help') {
    process.stdout.write(
      'vqa - Visual QA CLI (selfcheck + sheet + board)\n\n' +
      'Usage:\n' +
      '  node vqa.mjs selfcheck [--work-dir <dir>] [--require-video] [--json <report.json>]\n' +
      '  node vqa.mjs sheet <video-or-seq-dir> --out <sheet.png> [options]\n' +
      '  node vqa.mjs board [images|dir|glob|manifest.json ...] --out <board.png|jpg> [options]\n\n' +
      'Key sheet options:\n' +
      '  --work-dir <dir>            Explicit writable working dir (auto-probes tool/.tmp -> ~/.vqa-tmp -> TEMP -> out/.vqa-tmp)\n' +
      '  --json <report.json>        Also write JSON report to disk (stdout is always JSON)\n' +
      '  --mode <audit|preview>      Default: audit\n' +
      '  --pick <uniform|first-mid-last|frames|times>  Default: uniform\n' +
      '  --count <N>                 Default: 6\n' +
      '  --frames <0,24,48>          Explicit frame indices (with --pick frames)\n' +
      '  --times <0.0,12.5,34.0>     Explicit timestamps in sec (with --pick times)\n' +
      '  --fps <float>               Sequence FPS (never guessed)\n' +
      '  --start-frame <int>         Sequence origin frame number for t=0 (or with --start-time-sec)\n' +
      '  --start-time-sec <float>    Absolute time (sec) of first/origin frame\n' +
      '  --cols <int>                Columns per sheet (default: 2)\n' +
      '  --max-cells-per-page <int>  Max cells per page before auto-pagination (default: 6)\n' +
      '  --min-cell-ratio <float>    Min cell width / source width (default: 0.5; >=0.5 in audit)\n' +
      '  --max-sheet-width <int>     Max sheet width in px (default: 3840; reduces cols/paginates)\n\n' +
      'Key board options (loose images / A-B comparison):\n' +
      '  --manifest <list.json>      JSON array [{file, label, badge?}] or pair list [{a, b, label?}]\n' +
      '  --dir <dir> [--glob "*.png"] Read images from a folder with optional glob filter\n' +
      '  --dir-a <dirA> --dir-b <dirB> Pair matching filenames across two folders (auto enables --pair)\n' +
      '  --labels "L1,L2,..."        Comma-separated labels (or use path::label per input)\n' +
      '  --cols <int>                Columns in grid mode (default: min(3, N); --pair forces 2)\n' +
      '  --cell-width <int>          Cell width in px (default: >=50% of median source width)\n' +
      '  --title <text>              Title in header bar (Chinese msyh supported)\n' +
      '  --badge <none|index|frame>  Optional top-left corner badge (#01 or F0012)\n' +
      '  --pair [--label-a A --label-b B]  Before/After 2-column comparison board\n' +
      '  --out <board.png|jpg>       Required output path; auto-paginates as <stem>_p01.<ext>...\n' +
      '  --json <report.json>        Also write JSON report to disk\n'
    );
    process.exit(0);
  }

  const sub = argv[0];
  const { chosenPy, chosenFfmpeg, skipped } = resolveRuntime(argv, { probeAll: sub === 'selfcheck' });
  if (!chosenPy) {
    const payload = sub === 'selfcheck'
      ? {
          schema: 'vqa.selfcheck.v1',
          ok: false,
          temp_writable: false,
          capabilities: { image_sequence: false, video_mp4: false },
          python: { ok: false, path: null, version: null, pil: null, numpy: null, imageio_ffmpeg: null, error: 'no usable python interpreter found (WindowsApps stub ignored)', skipped },
          skipped_pythons: skipped,
          ffmpeg: { ok: !!chosenFfmpeg, path: chosenFfmpeg, version: null, error: chosenFfmpeg ? null : 'ffmpeg not found' },
          missing: ['python', 'Pillow', 'numpy', ...(chosenFfmpeg ? [] : ['ffmpeg'])],
        }
      : {
          schema: sub === 'board' ? 'vqa.board.v1' : 'vqa.sheet.v1',
          ok: false,
          error_code: 'MISSING_PYTHON',
          error: 'no usable Python runtime with Pillow + NumPy found (set VQA_PYTHON or run vqa selfcheck)',
          skipped_pythons: skipped,
          warnings: [],
        };
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    process.exit(3);
  }

  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', VQA_PYTHON_SKIPPED_JSON: JSON.stringify(skipped) };
  if (chosenFfmpeg && !env.VQA_FFMPEG) {
    env.VQA_FFMPEG = chosenFfmpeg;
  }

  const r = spawnSync(chosenPy.exe, [CORE_PY, ...argv], {
    stdio: 'inherit',
    env,
    windowsHide: true,
  });

  if (r.error) {
    process.stdout.write(JSON.stringify({
      schema: argv[0] === 'selfcheck' ? 'vqa.selfcheck.v1' : (argv[0] === 'board' ? 'vqa.board.v1' : 'vqa.sheet.v1'),
      ok: false,
      error_code: 'LAUNCHER_ERROR',
      error: String(r.error.message || r.error),
      warnings: [],
    }, null, 2) + '\n');
    process.exit(3);
  }

  process.exit(typeof r.status === 'number' ? r.status : 3);
}

main();
