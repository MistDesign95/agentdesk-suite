import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace DeskClip -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();'
$out = $env:DESK_CLIP_OUT
$seq = [DeskClip.U]::GetClipboardSequenceNumber()
Start-Process 'ms-screenclip:'
$deadline = (Get-Date).AddSeconds(120); $seen = $false; $gone = $null
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 120
  $now = [DeskClip.U]::GetClipboardSequenceNumber()
  if ($now -ne $seq) {
    Start-Sleep -Milliseconds 150
    $img = [System.Windows.Forms.Clipboard]::GetImage()
    if ($img) { $img.Save($out, [System.Drawing.Imaging.ImageFormat]::Png); $img.Dispose(); exit 0 }
    $seq = $now
  }
  if (Get-Process ScreenClippingHost -ErrorAction SilentlyContinue) { $seen = $true; $gone = $null }
  elseif ($seen) {
    if (-not $gone) { $gone = Get-Date }
    elseif (((Get-Date) - $gone).TotalMilliseconds -gt 1500) { exit 3 }
  }
}
exit 2
`;

let busy = false;

export function screenClipSupported() { return process.platform === 'win32'; }

export function screenClip() {
  if (!screenClipSupported()) return Promise.reject(Object.assign(new Error('只有 Windows 能直接框选截图'), { code: 'UNSUPPORTED' }));
  if (busy) return Promise.reject(Object.assign(new Error('上一次截图还没结束'), { code: 'BUSY' }));
  busy = true;
  const out = path.join(os.tmpdir(), `desk-clip-${process.pid}-${Date.now()}.png`);
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', SCRIPT],
      { windowsHide: true, timeout: 130_000, env: { ...process.env, DESK_CLIP_OUT: out } },
      (error) => {
        busy = false;
        const code = error ? error.code : 0;
        try {
          if (code === 0 && fs.existsSync(out)) return resolve(fs.readFileSync(out));
          if (code === 3 || code === 2) return resolve(null);
          reject(Object.assign(new Error('系统截图没有启动成功'), { code: 'FAILED' }));
        } finally { fs.rm(out, { force: true }, () => {}); }
      });
  });
}
