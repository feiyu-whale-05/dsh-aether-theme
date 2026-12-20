#Requires -Version 5.1
# 只截图，不点击。用于看当前 DSH 窗口状态。
param([string]$Out = 'D:\DSH-plugins\dsh-aether-theme\.evidence2\now.png')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
if (-not ('SBC' -as [type])) {
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class SBC {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public static IntPtr Find(string sub) {
    IntPtr f = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512); GetWindowTextW(h, sb, 512);
      if (sb.ToString().IndexOf(sub, StringComparison.Ordinal) >= 0) { f = h; return false; }
      return true;
    }, IntPtr.Zero);
    return f;
  }
  public static int[] Rect(IntPtr h) { RECT r; GetWindowRect(h, out r); return new int[]{ r.L, r.T, r.R-r.L, r.B-r.T }; }
}
"@
}
[SBC]::SetProcessDPIAware() | Out-Null
$h = [SBC]::Find('DeepSeek Harness')
if ($h -eq [IntPtr]::Zero) { Write-Output 'ERR: 找不到 DSH 主窗口'; exit 3 }
$r = [SBC]::Rect($h)
$bmp = New-Object System.Drawing.Bitmap $r[2], $r[3]
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r[0], $r[1], 0, 0, (New-Object System.Drawing.Size $r[2], $r[3]))
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output ("saved " + $Out + " rect=" + ($r -join ','))
