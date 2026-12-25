#Requires -Version 5.1
<#
.SYNOPSIS
    Pemeriksaan fondasi Affiliate Clipper Suite:
    drive C/D, Node.js, npm, yt-dlp, FFmpeg, dan uji runtime encoder h264_nvenc.

.DESCRIPTION
    Script ini hanya membaca kondisi sistem (tidak mengunduh, tidak menginstal,
    dan tidak menulis file). Semua path diperlakukan sebagai literal path.
    Exit code 0 jika seluruh pemeriksaan wajib PASS, selain itu 1.

.PARAMETER WarnFreeCGB
    Ambang peringatan (GB) sisa ruang Drive C. Default 20 GB.

.PARAMETER MinFreeCGB
    Ambang gagal (GB) sisa ruang Drive C. Default 3 GB.

.PARAMETER WarnFreeDGB
    Ambang peringatan (GB) sisa ruang Drive D. Default 20 GB.

.PARAMETER MinFreeDGB
    Ambang gagal (GB) sisa ruang Drive D. Default 5 GB.
#>
[CmdletBinding()]
param(
    [ValidateRange(1, 100000)]
    [int]$WarnFreeCGB = 20,

    [ValidateRange(1, 100000)]
    [int]$MinFreeCGB = 3,

    [ValidateRange(1, 100000)]
    [int]$WarnFreeDGB = 20,

    [ValidateRange(1, 100000)]
    [int]$MinFreeDGB = 5
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Continue'

$script:ProjectRoot = Split-Path -Parent $PSScriptRoot
$script:ExitCode = 0
$script:Checks = @()
$script:Invariant = [System.Globalization.CultureInfo]::InvariantCulture

function Add-CheckResult {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][ValidateSet('PASS', 'WARN', 'FAIL')][string]$Status,
        [Parameter(Mandatory = $true)][string]$Detail,
        [string]$Path = ''
    )

    $color = 'Green'
    if ($Status -eq 'WARN') { $color = 'Yellow' }
    if ($Status -eq 'FAIL') { $color = 'Red' }

    Write-Host ('  [{0}] {1}: {2}' -f $Status, $Name, $Detail) -ForegroundColor $color
    if (-not [string]::IsNullOrWhiteSpace($Path)) {
        Write-Host ('         -> {0}' -f $Path) -ForegroundColor DarkGray
    }

    if ($Status -eq 'FAIL') { $script:ExitCode = 1 }
    $script:Checks += [pscustomobject]@{
        Name   = $Name
        Status = $Status
        Detail = $Detail
    }
}

function Format-Number {
    param([double]$Value, [string]$Format = 'N2')
    return $Value.ToString($Format, $script:Invariant)
}

function Limit-Text {
    param([string]$Text, [int]$MaxLength = 220)
    if ([string]::IsNullOrWhiteSpace($Text)) { return '' }
    $oneLine = (($Text -replace '\s+', ' ').Trim())
    if ($oneLine.Length -le $MaxLength) { return $oneLine }
    return $oneLine.Substring(0, $MaxLength - 3) + '...'
}

function Get-FirstNonEmptyLine {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return '' }
    $lines = @($Text -split '\r?\n' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($lines.Count -eq 0) { return '' }
    return $lines[0].Trim()
}

function Resolve-Tool {
    param([string[]]$Candidates)
    foreach ($candidate in $Candidates) {
        $command = Get-Command -Name $candidate -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($null -ne $command) { return $command }
    }
    return $null
}

function Invoke-External {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @()
    )

    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & $FilePath @Arguments 2>&1
        $exitCode = $LASTEXITCODE
    }
    catch {
        return [pscustomobject]@{
            ExitCode = -1
            Output   = $_.Exception.Message
        }
    }
    finally {
        $ErrorActionPreference = $previousPreference
    }

    $text = (@($output) | ForEach-Object { "$_" }) -join [Environment]::NewLine
    return [pscustomobject]@{
        ExitCode = [int]$exitCode
        Output   = $text
    }
}

function Test-Drive {
    param(
        [Parameter(Mandatory = $true)][string]$Letter,
        [Parameter(Mandatory = $true)][int]$WarnFreeGB,
        [Parameter(Mandatory = $true)][int]$MinFreeGB
    )

    $label = 'Drive {0}' -f $Letter
    $root = '{0}:\' -f $Letter

    if (-not (Test-Path -LiteralPath $root)) {
        Add-CheckResult -Name $label -Status 'FAIL' -Detail 'Drive tidak ditemukan.'
        return
    }

    try {
        $drive = New-Object -TypeName System.IO.DriveInfo -ArgumentList $Letter
        if (-not $drive.IsReady) {
            Add-CheckResult -Name $label -Status 'FAIL' -Detail 'Drive tidak siap / tidak dapat diakses.'
            return
        }

        $totalGB = [double]$drive.TotalSize / 1GB
        $freeGB = [double]$drive.AvailableFreeSpace / 1GB
        $usedGB = $totalGB - $freeGB
        $freePct = 0.0
        if ($totalGB -gt 0) { $freePct = ($freeGB / $totalGB) * 100.0 }

        $detail = 'Sisa {0} GB dari {1} GB ({2}% bebas), terpakai {3} GB' -f `
            (Format-Number $freeGB), (Format-Number $totalGB), (Format-Number $freePct 'N1'), (Format-Number $usedGB)
        $pathInfo = '{0} (project root: {1})' -f $drive.RootDirectory.FullName, $script:ProjectRoot

        if ($freeGB -lt $MinFreeGB) {
            Add-CheckResult -Name $label -Status 'FAIL' -Detail ('{0}; di bawah batas minimum {1} GB.' -f $detail, $MinFreeGB) -Path $pathInfo
        }
        elseif ($freeGB -lt $WarnFreeGB) {
            Add-CheckResult -Name $label -Status 'WARN' -Detail ('{0}; di bawah ambang aman {1} GB.' -f $detail, $WarnFreeGB) -Path $pathInfo
        }
        else {
            Add-CheckResult -Name $label -Status 'PASS' -Detail $detail -Path $pathInfo
        }
    }
    catch {
        Add-CheckResult -Name $label -Status 'FAIL' -Detail ('Gagal membaca kapasitas: {0}' -f (Limit-Text $_.Exception.Message))
    }
}

Write-Host ''
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ' Affiliate Clipper Suite - Check Binaries' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ('  Waktu       : {0}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
Write-Host ('  Komputer    : {0}' -f $env:COMPUTERNAME)
Write-Host ('  ProjectRoot : {0}' -f $script:ProjectRoot)
Write-Host ''

# ------------------------------------------------------------------
# 1. Kapasitas Drive C dan D
# ------------------------------------------------------------------
Write-Host '[1/4] Kapasitas Drive' -ForegroundColor Cyan
Test-Drive -Letter 'C' -WarnFreeGB $WarnFreeCGB -MinFreeGB $MinFreeCGB
Test-Drive -Letter 'D' -WarnFreeGB $WarnFreeDGB -MinFreeGB $MinFreeDGB
Write-Host ''

# ------------------------------------------------------------------
# 2. Versi binary
# ------------------------------------------------------------------
Write-Host '[2/4] Versi Binary' -ForegroundColor Cyan

$nodeCommand = Resolve-Tool -Candidates @('node.exe', 'node')
if ($null -eq $nodeCommand) {
    Add-CheckResult -Name 'Node.js' -Status 'FAIL' -Detail 'Tidak ditemukan di PATH.'
}
else {
    $result = Invoke-External -FilePath $nodeCommand.Source -Arguments @('--version')
    if ($result.ExitCode -eq 0) {
        Add-CheckResult -Name 'Node.js' -Status 'PASS' -Detail ('versi {0}' -f (Get-FirstNonEmptyLine $result.Output)) -Path $nodeCommand.Source
    }
    else {
        Add-CheckResult -Name 'Node.js' -Status 'FAIL' -Detail ('gagal menjalankan --version: {0}' -f (Limit-Text $result.Output)) -Path $nodeCommand.Source
    }
}

# npm dijalankan lewat npm.cmd agar tidak terhalang ExecutionPolicy PowerShell.
$npmCommand = Resolve-Tool -Candidates @('npm.cmd', 'npm.exe')
if ($null -eq $npmCommand) {
    Add-CheckResult -Name 'npm' -Status 'FAIL' -Detail 'Tidak ditemukan di PATH.'
}
else {
    $result = Invoke-External -FilePath $npmCommand.Source -Arguments @('--version')
    if ($result.ExitCode -eq 0) {
        Add-CheckResult -Name 'npm' -Status 'PASS' -Detail ('versi {0}' -f (Get-FirstNonEmptyLine $result.Output)) -Path $npmCommand.Source
    }
    else {
        Add-CheckResult -Name 'npm' -Status 'FAIL' -Detail ('gagal menjalankan --version: {0}' -f (Limit-Text $result.Output)) -Path $npmCommand.Source
    }
}

# yt-dlp: prioritaskan bin\yt-dlp.exe portable di dalam proyek (Drive D), lalu PATH.
$localYtDlp = Join-Path -Path $script:ProjectRoot -ChildPath 'bin\yt-dlp.exe'
$ytdlpPath = $null
if (Test-Path -LiteralPath $localYtDlp -PathType Leaf) {
    $ytdlpPath = $localYtDlp
}
else {
    $ytdlpCommand = Resolve-Tool -Candidates @('yt-dlp.exe', 'yt-dlp.cmd', 'yt-dlp.bat')
    if ($null -ne $ytdlpCommand) { $ytdlpPath = $ytdlpCommand.Source }
}

if ($null -eq $ytdlpPath) {
    Add-CheckResult -Name 'yt-dlp' -Status 'FAIL' -Detail 'Tidak ditemukan di bin\yt-dlp.exe maupun PATH. Modul 1 (scrape) belum bisa berjalan.'
}
else {
    $result = Invoke-External -FilePath $ytdlpPath -Arguments @('--version')
    if ($result.ExitCode -eq 0) {
        Add-CheckResult -Name 'yt-dlp' -Status 'PASS' -Detail ('versi {0}' -f (Get-FirstNonEmptyLine $result.Output)) -Path $ytdlpPath
    }
    else {
        Add-CheckResult -Name 'yt-dlp' -Status 'FAIL' -Detail ('gagal menjalankan --version: {0}' -f (Limit-Text $result.Output)) -Path $ytdlpPath
    }
}

$ffmpegCommand = Resolve-Tool -Candidates @('ffmpeg.exe', 'ffmpeg')
if ($null -eq $ffmpegCommand) {
    Add-CheckResult -Name 'FFmpeg' -Status 'FAIL' -Detail 'Tidak ditemukan di PATH.'
}
else {
    $result = Invoke-External -FilePath $ffmpegCommand.Source -Arguments @('-hide_banner', '-version')
    if ($result.ExitCode -eq 0) {
        Add-CheckResult -Name 'FFmpeg' -Status 'PASS' -Detail (Limit-Text (Get-FirstNonEmptyLine $result.Output) 120) -Path $ffmpegCommand.Source
    }
    else {
        Add-CheckResult -Name 'FFmpeg' -Status 'FAIL' -Detail ('gagal menjalankan -version: {0}' -f (Limit-Text $result.Output)) -Path $ffmpegCommand.Source
    }
}

$ffprobeCommand = Resolve-Tool -Candidates @('ffprobe.exe', 'ffprobe')
if ($null -eq $ffprobeCommand) {
    Add-CheckResult -Name 'FFprobe (opsional)' -Status 'WARN' -Detail 'Tidak ditemukan di PATH; disarankan ada untuk inspeksi durasi/resolusi.'
}
else {
    $result = Invoke-External -FilePath $ffprobeCommand.Source -Arguments @('-hide_banner', '-version')
    if ($result.ExitCode -eq 0) {
        Add-CheckResult -Name 'FFprobe (opsional)' -Status 'PASS' -Detail ('versi {0}' -f (Get-FirstNonEmptyLine $result.Output)) -Path $ffprobeCommand.Source
    }
    else {
        Add-CheckResult -Name 'FFprobe (opsional)' -Status 'WARN' -Detail ('gagal menjalankan -version: {0}' -f (Limit-Text $result.Output)) -Path $ffprobeCommand.Source
    }
}
Write-Host ''

# ------------------------------------------------------------------
# 3. Uji runtime encoder h264_nvenc
# ------------------------------------------------------------------
Write-Host '[3/4] Uji Runtime Encoder h264_nvenc (GTX 1650 / Turing)' -ForegroundColor Cyan

if ($null -eq $ffmpegCommand -or $null -eq $ffmpegCommand.Source) {
    Add-CheckResult -Name 'Runtime h264_nvenc' -Status 'FAIL' -Detail 'Tidak dapat diuji karena FFmpeg tidak ditemukan.'
}
else {
    # Sumber video sintetis 1 detik; tidak menulis file (output ke null muxer).
    $nvencArguments = @(
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30:d=1',
        '-an', '-frames:v', '30',
        '-c:v', 'h264_nvenc',
        '-pix_fmt', 'yuv420p',
        '-f', 'null', '-'
    )
    $nvencResult = Invoke-External -FilePath $ffmpegCommand.Source -Arguments $nvencArguments
    if ($nvencResult.ExitCode -eq 0) {
        Add-CheckResult -Name 'Runtime h264_nvenc' -Status 'PASS' -Detail 'Encode 30 frame 640x360 yuv420p berhasil (NVENC aktif).'
    }
    else {
        Add-CheckResult -Name 'Runtime h264_nvenc' -Status 'FAIL' -Detail ('Encode uji gagal (exit {0}): {1}' -f $nvencResult.ExitCode, (Limit-Text $nvencResult.Output 260))

        # Uji fallback libx264 agar status fallback juga diketahui.
        $x264Arguments = @(
            '-hide_banner', '-loglevel', 'error',
            '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30:d=1',
            '-an', '-frames:v', '30',
            '-c:v', 'libx264',
            '-preset', 'veryfast',
            '-pix_fmt', 'yuv420p',
            '-f', 'null', '-'
        )
        $x264Result = Invoke-External -FilePath $ffmpegCommand.Source -Arguments $x264Arguments
        if ($x264Result.ExitCode -eq 0) {
            Add-CheckResult -Name 'Fallback libx264' -Status 'PASS' -Detail 'Fallback CPU dapat dipakai selama h264_nvenc bermasalah.'
        }
        else {
            Add-CheckResult -Name 'Fallback libx264' -Status 'FAIL' -Detail ('Encode uji fallback gagal (exit {0}): {1}' -f $x264Result.ExitCode, (Limit-Text $x264Result.Output 260))
        }
    }
}
Write-Host ''

# ------------------------------------------------------------------
# 4. Ringkasan
# ------------------------------------------------------------------
Write-Host '[4/4] Ringkasan' -ForegroundColor Cyan
foreach ($check in $script:Checks) {
    $color = 'Green'
    if ($check.Status -eq 'WARN') { $color = 'Yellow' }
    if ($check.Status -eq 'FAIL') { $color = 'Red' }
    Write-Host ('  {0,-22} {1,-4} {2}' -f $check.Name, $check.Status, $check.Detail) -ForegroundColor $color
}
Write-Host ''

$failCount = @($script:Checks | Where-Object { $_.Status -eq 'FAIL' }).Count
$warnCount = @($script:Checks | Where-Object { $_.Status -eq 'WARN' }).Count
$passCount = @($script:Checks | Where-Object { $_.Status -eq 'PASS' }).Count

Write-Host ('  Total: {0} PASS, {1} WARN, {2} FAIL' -f $passCount, $warnCount, $failCount) -ForegroundColor Cyan
if ($script:ExitCode -eq 0) {
    Write-Host '  HASIL AKHIR: LULUS - fondasi siap dipakai.' -ForegroundColor Green
}
else {
    Write-Host '  HASIL AKHIR: GAGAL - selesaikan item FAIL di atas sebelum lanjut produksi.' -ForegroundColor Red
}
Write-Host ''

exit $script:ExitCode
