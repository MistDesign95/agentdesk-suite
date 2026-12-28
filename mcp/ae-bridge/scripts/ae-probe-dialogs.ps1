param(
  [switch]$Human,
  [switch]$Gate,
  [switch]$RecoveryInfo
)
$ErrorActionPreference = 'Stop'
if (-not $Gate) { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) }

$cs = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class AebDialogProbe {
    public delegate bool EnumProc(IntPtr h, IntPtr l);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, EnumProc cb, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsHungAppWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr h, int idx);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);

    const uint GW_OWNER = 4;
    const int GWL_STYLE = -16;
    const int GWL_EXSTYLE = -20;
    const uint WS_POPUP = 0x80000000;
    const uint DS_MODALFRAME = 0x00000080;
    const uint WS_EX_TOOLWINDOW = 0x00000080;
    const uint WS_EX_DLGMODALFRAME = 0x00000001;

    // The .NET MainWindowHandle heuristic sometimes selects a floating panel's
    // SysShadow. Require one real, visible, unowned AE application window.
    static bool IsMain(string cls, string title, bool owned, bool tool) {
        return !owned && !tool && cls.StartsWith("AE_CApplication_", StringComparison.Ordinal)
            && title.IndexOf("After Effects", StringComparison.OrdinalIgnoreCase) >= 0;
    }
    public static long SelectMain(WinInfo[] windows) {
        long found = 0;
        foreach (var w in windows) {
            if (!IsMain(w.className,w.title,w.ownerHwnd != 0,w.isToolWindow)) continue;
            if (found != 0) return 0;
            found = w.hwnd;
        }
        return found;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct GuiState {
        public int size, flags;
        public IntPtr active, focus, capture, menuOwner, moveSize, caret;
        public RECT rcCaret;
    }
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint tid, ref GuiState state);
    [DllImport("user32.dll")] static extern IntPtr GetLastActivePopup(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    // A floating Drover panel is routine. An active, unrecognized tool
    // window or ownerless popup can be a custom AE prompt. Fail closed.
    public static string CheckActive(WinInfo[] windows, long main, long active) {
        if (active == main && main != 0) return "ready";
        foreach (var w in windows) {
            if (w.hwnd != active) continue;
            if (w.enabled && w.ownerHwnd == main && w.isToolWindow && !w.isModalStyle &&
                w.className == "DroverLord - Window Class") return "ready";
            return "window_unknown";
        }
        return "window_unknown";
    }
    public static string Decide(WinInfo[] windows, long main) {
        if (main == 0) return "window_unknown";
        foreach (var w in windows) {
            if (w.hwnd == main) {
                if (!w.enabled) return "modal_blocked";
            } else if (w.className == "#32770" || w.isModalStyle ||
                       (w.ownerHwnd != 0 && !w.isToolWindow && w.isPopup &&
                        w.className != "tooltips_class32" && w.className != "IME" && w.className != "MSCTFIME UI")) {
                return "modal_blocked";
            }
        }
        return "ready";
    }
    // Never use evalScript as a window probe. Do not read UIA, change focus
    // or send any messages to controls on this path.
    public static string CheckForeground(bool unproven, long main, long foreground) {
        return unproven && foreground != main ? "activate_ae" : "ready";
    }
    public static string Gate(uint pid, bool unproven) {
        long first, second;
        string check=Sample(pid,out first);
        if (check!="ready") return check;
        check=CheckForeground(unproven, first, GetForegroundWindow().ToInt64());
        if (check!="ready") return check;
        System.Threading.Thread.Sleep(175);
        check=Sample(pid,out second);
        if (check!="ready") return check;
        if (first!=second) return "window_unknown";
        return CheckForeground(unproven, second, GetForegroundWindow().ToInt64());
    }
    static string Sample(uint pid, out long selected) {
        selected=0;
        var list = new List<WinInfo>();
        if (!EnumWindows((h, unused) => {
            uint p;
            if (GetWindowThreadProcessId(h, out p) == 0 || p != pid || !IsWindowVisible(h)) return true;
            uint ex = (uint)GetWindowLongW(h, GWL_EXSTYLE);
            list.Add(new WinInfo {
                hwnd=h.ToInt64(), className=GetClass(h), title=GetText(h),
                ownerHwnd=GetWindow(h,GW_OWNER).ToInt64(), enabled=IsWindowEnabled(h),
                isToolWindow=(ex & WS_EX_TOOLWINDOW) != 0,
                isPopup=((uint)GetWindowLongW(h,GWL_STYLE) & WS_POPUP) != 0,
                isModalStyle=(ex & WS_EX_DLGMODALFRAME) != 0
            });
            return true;
        }, IntPtr.Zero)) return "window_unknown";
        var all=list.ToArray();
        selected=SelectMain(all);
        var main=new IntPtr(selected);
        string result=Decide(all, main.ToInt64());
        if (result != "ready") return result;
        uint actual;
        uint thread=GetWindowThreadProcessId(main, out actual);
        if (thread == 0 || actual != pid || !IsWindowVisible(main)) return "window_unknown";
        if (!IsWindowEnabled(main)) return "modal_blocked";
        if (IsHungAppWindow(main)) return "host_unresponsive";
        var gui = new GuiState();
        gui.size=Marshal.SizeOf(typeof(GuiState));
        if (!GetGUIThreadInfo(thread,ref gui)) return "window_unknown";
        if ((gui.flags & 0x1e) != 0 || gui.capture != IntPtr.Zero || gui.menuOwner != IntPtr.Zero ||
            gui.moveSize != IntPtr.Zero) return "window_unknown";
        // A background AE thread may have neither an active nor a focused
        // window. Explain the refusal without relaxing any of the gates.
        if (gui.active == IntPtr.Zero && gui.focus == IntPtr.Zero &&
            GetForegroundWindow() != main) return "activate_ae";
        if (CheckActive(all, selected, gui.active.ToInt64()) != "ready") return "window_unknown";
        IntPtr pop=GetLastActivePopup(main);
        if (pop != IntPtr.Zero && pop != main && IsWindowVisible(pop) &&
            ((uint)GetWindowLongW(pop,GWL_EXSTYLE) & WS_EX_TOOLWINDOW) == 0) return "modal_blocked";
        return IsWindowEnabled(main) ? "ready" : "modal_blocked";
    }
    public class WinInfo {
        public long hwnd;
        public string className;
        public string title;
        public bool enabled;
        public long ownerHwnd;
        public bool isPopup;
        public bool isModalStyle;
        public bool isToolWindow;
        public int width;
        public int height;
        public string[] texts;
        public string[] buttons;
    }

    public class ProbeResult {
        public uint pid;
        public long mainHwnd;
        public string mainTitle;
        public bool mainEnabled;
        public WinInfo[] modals;
    }

    static string GetText(IntPtr h) {
        var sb = new StringBuilder(512);
        GetWindowTextW(h, sb, 512);
        return sb.ToString().Trim();
    }

    static string GetClass(IntPtr h) {
        var sb = new StringBuilder(256);
        GetClassNameW(h, sb, 256);
        return sb.ToString();
    }

    public static ProbeResult Inspect(uint pid) {
        var all = new List<WinInfo>();
        EnumWindows((h, l) => {
            uint p;
            GetWindowThreadProcessId(h, out p);
            if (p != pid || !IsWindowVisible(h)) return true;

            RECT r;
            if (!GetWindowRect(h, out r)) return true;
            int w = r.Right - r.Left;
            int hh = r.Bottom - r.Top;
            if (w <= 2 || hh <= 2) return true;

            string cls = GetClass(h);
            string title = GetText(h);
            IntPtr owner = GetWindow(h, GW_OWNER);
            uint style = (uint)GetWindowLongW(h, GWL_STYLE);
            uint exStyle = (uint)GetWindowLongW(h, GWL_EXSTYLE);

            var texts = new List<string>();
            var buttons = new List<string>();
            EnumChildWindows(h, (ch, cl) => {
                if (!IsWindowVisible(ch)) return true;
                string ccls = GetClass(ch);
                string ct = GetText(ch);
                if (ct.Length == 0) return true;
                if (ccls == "Button") {
                    if (!buttons.Contains(ct) && buttons.Count < 10) buttons.Add(ct);
                } else {
                    if (!texts.Contains(ct) && texts.Count < 16) texts.Add(ct);
                }
                return true;
            }, IntPtr.Zero);

            all.Add(new WinInfo {
                hwnd = h.ToInt64(),
                className = cls,
                title = title,
                enabled = IsWindowEnabled(h),
                ownerHwnd = owner.ToInt64(),
                isPopup = (style & WS_POPUP) != 0,
                isModalStyle = ((style & DS_MODALFRAME) != 0) || ((exStyle & WS_EX_DLGMODALFRAME) != 0),
                isToolWindow = (exStyle & WS_EX_TOOLWINDOW) != 0,
                width = w,
                height = hh,
                texts = texts.ToArray(),
                buttons = buttons.ToArray()
            });
            return true;
        }, IntPtr.Zero);

        long selected = SelectMain(all.ToArray());
        WinInfo mainWin = all.Find(w => w.hwnd == selected);

        bool mainEnabled = mainWin == null ? true : mainWin.enabled;
        long mainHwnd = mainWin == null ? 0 : mainWin.hwnd;
        var modals = new List<WinInfo>();

        foreach (var w in all) {
            if (w.hwnd == mainHwnd) continue;
            if (w.className == "tooltips_class32" || w.className == "IME" || w.className == "MSCTFIME UI") continue;

            bool isStdDialog = (w.className == "#32770") && (w.title.Length > 0 || w.ownerHwnd == mainHwnd || !mainEnabled);
            bool isOwnedModal = (w.ownerHwnd != 0) && !w.isToolWindow && (w.isModalStyle || w.isPopup || !mainEnabled || w.title.Length > 0);
            bool isBlockingTop = (!mainEnabled) && w.enabled && !w.isToolWindow && (w.width >= 120 && w.height >= 60);

            if (isStdDialog || isOwnedModal || isBlockingTop) {
                modals.Add(w);
            }
        }

        return new ProbeResult {
            pid = pid,
            mainHwnd = mainHwnd,
            mainTitle = mainWin == null ? "" : mainWin.title,
            mainEnabled = mainEnabled,
            modals = modals.ToArray()
        };
    }
}
'@

if (-not ('AebDialogProbe' -as [type])) {
  Add-Type -TypeDefinition $cs -Language CSharp
}

$procs = @(Get-Process AfterFX -ErrorAction SilentlyContinue)
if ($Gate) {
  if ($procs.Count -ne 1) { Write-Output 'window_unknown'; exit 0 }
  $target = $procs[0]
  # AE can report an enabled window yet reject CEP at line 0 during
  # startup. No background rescue of a stalled, unproven timer. Normal
  # file-queue requests, status and established sessions are unaffected.
  $unproven = $true
  try {
    $a = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../queue/alive.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $unproven = -not ($a.processed -gt 0 -and $a.lastReq)
  } catch {}
  $state = [AebDialogProbe]::Gate([uint32]$target.Id, $unproven)
  if ($RecoveryInfo -and $state -eq 'ready') {
    $started = ([DateTimeOffset]$target.StartTime).ToUnixTimeMilliseconds()
    if ($target.HasExited -or $started -le 0) { Write-Output 'window_unknown'; exit 0 }
    Write-Output (@{ pid = $target.Id; startMs = $started } | ConvertTo-Json -Compress)
  } else { Write-Output $state }
  exit 0
}
if ($procs.Count -eq 0) {
  $res = [ordered]@{
    ok = $true
    aeRunning = $false
    pid = $null
    probeState = "ae_not_running"
    mainWindowFound = $false
    mainWindowTitle = ""
    mainWindowEnabled = $null
    modalBlocked = $false
    evidence = "ae_not_running"
    dialogs = @()
  }
  if ($Human) {
    Write-Output "AE_RUNNING=false PROBE_STATE=ae_not_running"
    Write-Output "MODAL_BLOCKED=false"
  } else {
    Write-Output ($res | ConvertTo-Json -Depth 6 -Compress)
  }
  exit 0
}

$proc = $procs[0]
$probe = [AebDialogProbe]::Inspect([uint32]$proc.Id)

# Optional best-effort UI Automation text extraction for custom-drawn AE dialogs (when modal evidence exists)
$uiaAvailable = $false
if ($probe.modals.Length -gt 0 -or (-not $probe.mainEnabled)) {
  try {
    Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
    Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop
    $uiaAvailable = $true
  } catch { $uiaAvailable = $false }
}

$dialogs = @()
foreach ($m in $probe.modals) {
  $extraTexts = @()
  if ($uiaAvailable -and $m.texts.Length -eq 0) {
    try {
      $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$m.hwnd)
      if ($el) {
        $cond = [System.Windows.Automation.Condition]::TrueCondition
        $children = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
        $seen = New-Object 'System.Collections.Generic.HashSet[string]'
        $limit = [Math]::Min($children.Count, 40)
        for ($i = 0; $i -lt $limit; $i++) {
          $nm = $children.Item($i).Current.Name
          if ($nm -and $nm.Trim().Length -gt 0 -and $nm.Trim() -ne $m.title) {
            if ($seen.Add($nm.Trim())) {
              $extraTexts += $nm.Trim()
              if ($extraTexts.Count -ge 12) { break }
            }
          }
        }
      }
    } catch { }
  }
  $allTexts = @($m.texts) + @($extraTexts)
  $dialogs += [ordered]@{
    hwnd = ("0x{0:X}" -f $m.hwnd)
    className = $m.className
    title = $m.title
    enabled = $m.enabled
    ownedByMain = ($m.ownerHwnd -ne 0 -and $m.ownerHwnd -eq $probe.mainHwnd)
    isModalStyle = $m.isModalStyle
    size = "$($m.width)x$($m.height)"
    texts = @($allTexts | Select-Object -Unique -First 12)
    buttons = @($m.buttons)
  }
}

$mainFound = ($probe.mainHwnd -ne 0)

if (-not $mainFound -and $dialogs.Count -eq 0) {
  # Isolated/non-interactive desktop: process exists, but we cannot enumerate its windows.
  # Never report modalBlocked=false or mainWindowEnabled=true without window visibility.
  $out = [ordered]@{
    ok = $true
    aeRunning = $true
    pid = $proc.Id
    probeState = "window_invisible_or_isolated"
    mainWindowFound = $false
    mainWindowTitle = ""
    mainWindowEnabled = $null
    modalBlocked = $null
    evidence = "main_window_not_visible_in_this_session"
    dialogs = @()
  }
  if ($Human) {
    Write-Output ("AE_RUNNING=true PID={0} PROBE_STATE=window_invisible_or_isolated MAIN_FOUND=false MODAL_BLOCKED=unknown" -f $proc.Id)
  } else {
    Write-Output ($out | ConvertTo-Json -Depth 6 -Compress)
  }
  exit 0
}

$modalBlocked = (-not $probe.mainEnabled) -or ($dialogs.Count -gt 0)
$evidence = if (-not $probe.mainEnabled -and $dialogs.Count -gt 0) {
  "main_window_disabled_and_modal_found"
} elseif (-not $probe.mainEnabled) {
  "main_window_disabled"
} elseif ($dialogs.Count -gt 0) {
  "visible_modal_dialog_found"
} else {
  "none"
}

$out = [ordered]@{
  ok = $true
  aeRunning = $true
  pid = $proc.Id
  probeState = "ok"
  mainWindowFound = $mainFound
  mainWindowTitle = $probe.mainTitle
  mainWindowEnabled = $probe.mainEnabled
  modalBlocked = $modalBlocked
  evidence = $evidence
  dialogs = $dialogs
}

if ($Human) {
  Write-Output ("AE_RUNNING=true PID={0} PROBE_STATE=ok MAIN_FOUND={1} MAIN_ENABLED={2} MODAL_BLOCKED={3} EVIDENCE={4}" -f $proc.Id, $mainFound, $probe.mainEnabled, $modalBlocked, $evidence)
  foreach ($d in $dialogs) {
    $txt = if ($d.texts.Count -gt 0) { " | text: " + (($d.texts -join " / ").Substring(0, [Math]::Min(160, ($d.texts -join " / ").Length))) } else { "" }
    Write-Output ("DIALOG [{0}] title='{1}' size={2} ownedByMain={3}{4}" -f $d.className, $d.title, $d.size, $d.ownedByMain, $txt)
  }
} else {
  Write-Output ($out | ConvertTo-Json -Depth 6 -Compress)
}
