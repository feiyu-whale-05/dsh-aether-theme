#Requires -Version 5.1
# 把 DSH 主窗口从最小化恢复并置前（用于测试），可选等待后截图。
param(
  [long]$Hwnd = 0,
  [switch]$NoShot,
  [string]$Out = 'D:\DSH-plugins\dsh-aether-theme\.evidence2\restored.png'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
if (-not ('DSHW' -as [type])) {
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DSHW {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public static int[] Rect(IntPtr h) { RECT r; GetWindowRect(h, out r); return new int[]{ r.L, r.T, r.R-r.L, r.B-r.T }; }
}
"@
}
[DSHW]::SetProcessDPIAware() | Out-Null
$h = [IntPtr]$Hwnd
if ($Hwnd -eq 0) { Write-Output 'ERR: 需要 -Hwnd'; exit 2 }
if ([DSHW]::IsIconic($h)) { [DSHW]::ShowWindow($h, 9) | Out-Null }   # SW_RESTORE
Start-Sleep -Milliseconds 400
[DSHW]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 800
$r = [DSHW]::Rect($h)
Write-Output ("window rect: " + ($r -join ','))
if (-not $NoShot) {
  $bmp = New-Object System.Drawing.Bitmap $r[2], $r[3]
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($r[0], $r[1], 0, 0, (New-Object System.Drawing.Size $r[2], $r[3]))
  $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
  Write-Output ("saved " + $Out)
}
