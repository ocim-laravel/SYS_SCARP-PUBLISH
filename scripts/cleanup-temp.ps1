#Requires -Version 5.1
<#
.SYNOPSIS
    Pembersih aman folder data/temp/ Affiliate Clipper Suite (Drive D).

.DESCRIPTION
    Hanya menghapus isi <projectRoot>\data\temp\ (file & subfolder sementara).
    GUARDRAIL:
      - Tidak pernah menyentuh media/asset/, data/state/, data/cache/, config/, atau folder proyek lain.
      - Tidak menghapus job berstatus FAILED/ERROR (token id, job_folder, session_folder, dan
        path job yang berada di dalam data/temp dilindungi).
      - Melewati file yang lebih baru dari -MinAgeMinutes (default 10 menit) agar proses yang
        sedang berjalan tidak terganggu.
      - Melewati junction/symlink (reparse point) dan file yang sedang terkunci.
      - Folder data/temp itu sendiri selalu dipertahankan.

.PARAMETER MinAgeMinutes
    Hanya hapus file yang terakhir diubah minimal sekian menit lalu. Default 10. Isi 0 untuk semua.

.PARAMETER DryRun
    Tampilkan rencana pembersihan tanpa menghapus apa pun.

.EXAMPLE
    powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-temp.ps1
    powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-temp.ps1 -DryRun
    powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-temp.ps1 -MinAgeMinutes 30
#>
[CmdletBinding()]
param(
    [ValidateRange(0, 525600)]
    [int]$MinAgeMinutes = 10,

    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Continue'

$script:ProjectRoot = [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot)).TrimEnd('\')
$script:DataRoot = [System.IO.Path]::GetFullPath((Join-Path $script:ProjectRoot 'data')).TrimEnd('\')
$script:MediaRoot = [System.IO.Path]::GetFullPath((Join-Path $script:ProjectRoot 'media\asset')).TrimEnd('\')
$script:TempRoot = [System.IO.Path]::GetFullPath((Join-Path $script:DataRoot 'temp')).TrimEnd('\')
$script:QueueFile = Join-Path $script:DataRoot 'state\queue.db.json'
$script:ProtectedTokens = New-Object System.Collections.Generic.List[string]
$script:ProtectedPaths = New-Object System.Collections.Generic.List[string]
$script:Invariant = [System.Globalization.CultureInfo]::InvariantCulture

function Format-Size {
    param([double]$Bytes)
    if ($Bytes -ge 1TB) { return ('{0} TB' -f ($Bytes / 1TB).ToString('N2', $script:Invariant)) }
    if ($Bytes -ge 1GB) { return ('{0} GB' -f ($Bytes / 1GB).ToString('N2', $script:Invariant)) }
    if ($Bytes -ge 1MB) { return ('{0} MB' -f ($Bytes / 1MB).ToString('N1', $script:Invariant)) }
    if ($Bytes -ge 1KB) { return ('{0} KB' -f ($Bytes / 1KB).ToString('N1', $script:Invariant)) }
    return ('{0} B' -f [int]$Bytes)
}

function Get-FreeBytes {
    param([string]$DriveLetter)
    try {
        $root = '{0}:\' -f $DriveLetter
        if (-not (Test-Path -LiteralPath $root)) { return $null }
        $info = New-Object System.IO.DriveInfo -ArgumentList $DriveLetter
        if (-not $info.IsReady) { return $null }
        return [double]$info.AvailableFreeSpace
    }
    catch {
        return $null
    }
}

function Test-IsInside {
    param([string]$ChildPath, [string]$ParentPath)
    $child = [System.IO.Path]::GetFullPath($ChildPath).TrimEnd('\')
    $parent = [System.IO.Path]::GetFullPath($ParentPath).TrimEnd('\')
    if ($child.Equals($parent, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    return $child.StartsWith($parent + '\', [System.StringComparison]::OrdinalIgnoreCase)
}

function Test-IsReparsePoint {
    param([System.IO.FileSystemInfo]$Item)
    try {
        return (($Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
    }
    catch {
        return $false
    }
}

function Add-ProtectedPath {
    param([string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) { return }
    try {
        $full = [System.IO.Path]::GetFullPath($Value).TrimEnd('\')
        if (Test-IsInside -ChildPath $full -ParentPath $script:TempRoot) {
            if (-not $script:ProtectedPaths.Contains($full)) { $script:ProtectedPaths.Add($full) }
        }
    }
    catch {
        # path tidak valid -> abaikan
    }
}

function Add-ProtectedToken {
    param([string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) { return }
    $token = $Value.Trim()
    # Token sangat pendek (1-2 karakter) terlalu luas dan justru bisa melindungi semua file.
    if ($token.Length -lt 3) { return }
    if (-not $script:ProtectedTokens.Contains($token)) { $script:ProtectedTokens.Add($token) }
}

function Read-ProtectedJobs {
    if (-not (Test-Path -LiteralPath $script:QueueFile -PathType Leaf)) {
        Write-Host ('  [INFO] queue.db.json tidak ditemukan di {0}; tidak ada token job error yang dilindungi.' -f $script:QueueFile) -ForegroundColor DarkGray
        return
    }
    try {
        $raw = [System.IO.File]::ReadAllText($script:QueueFile)
        if ($raw.Length -gt 0 -and $raw[0] -eq [char]0xFEFF) { $raw = $raw.Substring(1) }
        $parsed = $raw | ConvertFrom-Json
    }
    catch {
        Write-Host ('  [WARN] queue.db.json tidak dapat dibaca ({0}); proteksi token job error dilewati.' -f $_.Exception.Message) -ForegroundColor Yellow
        return
    }

    $jobs = @()
    if ($null -ne $parsed -and $parsed.PSObject.Properties.Name -contains 'jobs') {
        $jobs = @($parsed.jobs)
    }

    $errorCount = 0
    foreach ($job in $jobs) {
        if ($null -eq $job) { continue }
        $status = ''
        if ($job.PSObject.Properties.Name -contains 'status' -and $null -ne $job.status) {
            $status = [string]$job.status
        }
        if ($status -notmatch '^(FAILED|ERROR)$') { continue }

        $errorCount += 1
        foreach ($field in @('id', 'job_folder', 'session_folder')) {
            if ($job.PSObject.Properties.Name -contains $field) {
                Add-ProtectedToken -Value ([string]$job.$field)
            }
        }
        foreach ($field in @('local_path', 'relative_path', 'final_video_path', 'metadata_path', 'info_json_path', 'naskah_path', 'voiceover_path', 'captions_ass_path', 'captions_srt_path')) {
            if ($job.PSObject.Properties.Name -contains $field) {
                Add-ProtectedPath -Value ([string]$job.$field)
            }
        }
    }

    Write-Host ('  [INFO] Job berstatus FAILED/ERROR dilindungi: {0} job ({1} token, {2} path di dalam temp).' -f $errorCount, $script:ProtectedTokens.Count, $script:ProtectedPaths.Count) -ForegroundColor DarkGray
}

function Test-IsProtected {
    param([string]$FullPath)
    $normalized = [System.IO.Path]::GetFullPath($FullPath).TrimEnd('\')
    foreach ($protectedPath in $script:ProtectedPaths) {
        if (Test-IsInside -ChildPath $normalized -ParentPath $protectedPath) { return $true }
    }

    $relative = $normalized.Substring($script:TempRoot.Length).TrimStart('\')
    if ([string]::IsNullOrWhiteSpace($relative)) { return $true }
    $segments = @($relative -split '[\\/]+' | Where-Object { $_ -ne '' })
    foreach ($token in $script:ProtectedTokens) {
        foreach ($segment in $segments) {
            if ($segment.Equals($token, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
        }
        if ($token.Length -ge 5 -and $relative.IndexOf($token, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            return $true
        }
    }
    return $false
}

function Assert-SafeTempRoot {
    $expected = [System.IO.Path]::GetFullPath((Join-Path $script:ProjectRoot 'data\temp')).TrimEnd('\')
    if (-not $script:TempRoot.Equals($expected, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Path temp tidak sesuai ekspektasi data\temp proyek.'
    }
    if (-not (Test-IsInside -ChildPath $script:TempRoot -ParentPath $script:DataRoot)) {
        throw 'Path temp berada di luar folder data proyek.'
    }
    if ($script:TempRoot.Equals($script:DataRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Path temp tidak boleh sama dengan folder data.'
    }
    if ((Test-IsInside -ChildPath $script:TempRoot -ParentPath $script:MediaRoot) -or (Test-IsInside -ChildPath $script:MediaRoot -ParentPath $script:TempRoot)) {
        throw 'Path temp tidak boleh beririsan dengan media/asset.'
    }
}

Write-Host ''
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ' Affiliate Clipper Suite - Cleanup Temp (Drive D)' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ('  Waktu        : {0}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
Write-Host ('  ProjectRoot  : {0}' -f $script:ProjectRoot)
Write-Host ('  TempRoot     : {0}' -f $script:TempRoot)
Write-Host ('  MinAge       : {0} menit{1}' -f $MinAgeMinutes, $(if ($DryRun) { ' (DRY RUN - tidak menghapus)' } else { '' }))
Write-Host ''

try {
    Assert-SafeTempRoot
}
catch {
    Write-Host ('  [FAIL] Guardrail path: {0}' -f $_.Exception.Message) -ForegroundColor Red
    exit 1
}

if (-not (Test-Path -LiteralPath $script:TempRoot -PathType Container)) {
    Write-Host '  [INFO] Folder data/temp belum ada; tidak ada yang dibersihkan.' -ForegroundColor Green
    Write-Host ''
    exit 0
}

$freeBefore = Get-FreeBytes -DriveLetter 'D'
if ($null -ne $freeBefore) {
    Write-Host ('  Ruang Drive D sebelum: {0} bebas' -f (Format-Size $freeBefore)) -ForegroundColor DarkGray
}

Read-ProtectedJobs

$cutoff = (Get-Date).AddMinutes(-1 * $MinAgeMinutes)
$candidateFiles = New-Object System.Collections.Generic.List[System.IO.FileInfo]
$candidateDirs = New-Object System.Collections.Generic.List[System.IO.DirectoryInfo]
$skippedProtected = 0
$skippedYoung = 0
$skippedReparse = 0
$failed = New-Object System.Collections.Generic.List[string]

try {
    $entries = @(Get-ChildItem -LiteralPath $script:TempRoot -Force -Recurse -ErrorAction SilentlyContinue)
}
catch {
    Write-Host ('  [FAIL] Gagal membaca isi data/temp: {0}' -f $_.Exception.Message) -ForegroundColor Red
    exit 1
}

foreach ($entry in $entries) {
    if ($null -eq $entry) { continue }
    try {
        $full = [System.IO.Path]::GetFullPath($entry.FullName).TrimEnd('\')
    }
    catch {
        continue
    }

    # Guardrail keras: jangan pernah keluar dari data/temp.
    if (-not (Test-IsInside -ChildPath $full -ParentPath $script:TempRoot) -or $full.Equals($script:TempRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        continue
    }

    if (Test-IsReparsePoint -Item $entry) {
        $skippedReparse += 1
        continue
    }

    if (Test-IsProtected -FullPath $full) {
        $skippedProtected += 1
        continue
    }

    if ($entry.PSObject.Properties.Name -contains 'PSIsContainer' -and $entry.PSIsContainer) {
        $candidateDirs.Add([System.IO.DirectoryInfo]$entry)
    }
    else {
        if ($MinAgeMinutes -gt 0 -and $entry.LastWriteTime -gt $cutoff) {
            $skippedYoung += 1
            continue
        }
        $candidateFiles.Add([System.IO.FileInfo]$entry)
    }
}

$plannedBytes = 0.0
foreach ($file in $candidateFiles) { $plannedBytes += [double]$file.Length }

$deletedFiles = 0
$deletedBytes = 0.0
foreach ($file in $candidateFiles) {
    if ($DryRun) { continue }
    try {
        $size = [double]$file.Length
        Remove-Item -LiteralPath $file.FullName -Force -ErrorAction Stop
        $deletedFiles += 1
        $deletedBytes += $size
    }
    catch {
        $failed.Add(('{0} ({1})' -f $file.FullName, $_.Exception.Message))
    }
}

# Hapus subfolder yang kosong dari yang terdalam agar data/temp tetap ada.
$removedDirs = 0
$sortedDirs = @($candidateDirs | Sort-Object { $_.FullName.Length } -Descending)
foreach ($dir in $sortedDirs) {
    if ($DryRun) { continue }
    try {
        if (-not (Test-Path -LiteralPath $dir.FullName -PathType Container)) { continue }
        $children = @(Get-ChildItem -LiteralPath $dir.FullName -Force -ErrorAction SilentlyContinue)
        if ($children.Count -gt 0) { continue }
        Remove-Item -LiteralPath $dir.FullName -Force -ErrorAction Stop
        $removedDirs += 1
    }
    catch {
        $failed.Add(('{0} ({1})' -f $dir.FullName, $_.Exception.Message))
    }
}

Write-Host ''
Write-Host '[Ringkasan]' -ForegroundColor Cyan
if ($DryRun) {
    Write-Host ('  Mode DRY RUN: {0} file ({1}) siap dihapus; {2} subfolder kosong akan dibersihkan.' -f $candidateFiles.Count, (Format-Size $plannedBytes), $candidateDirs.Count) -ForegroundColor Yellow
}
else {
    Write-Host ('  File terhapus      : {0} ({1})' -f $deletedFiles, (Format-Size $deletedBytes)) -ForegroundColor Green
    Write-Host ('  Subfolder kosong   : {0}' -f $removedDirs) -ForegroundColor Green
}
Write-Host ('  Dilewati (protected): {0}' -f $skippedProtected) -ForegroundColor DarkGray
Write-Host ('  Dilewati (terlalu baru < {0} mnt): {1}' -f $MinAgeMinutes, $skippedYoung) -ForegroundColor DarkGray
Write-Host ('  Dilewati (reparse/symlink): {0}' -f $skippedReparse) -ForegroundColor DarkGray
if ($failed.Count -gt 0) {
    Write-Host ('  Gagal dihapus (terkunci/dipakai proses): {0}' -f $failed.Count) -ForegroundColor Yellow
    foreach ($failure in @($failed | Select-Object -First 8)) {
        Write-Host ('    - {0}' -f $failure) -ForegroundColor DarkYellow
    }
    if ($failed.Count -gt 8) { Write-Host ('    ... {0} lainnya' -f ($failed.Count - 8)) -ForegroundColor DarkYellow }
}

$freeAfter = Get-FreeBytes -DriveLetter 'D'
if ($null -ne $freeAfter) {
    Write-Host ('  Ruang Drive D sesudah: {0} bebas' -f (Format-Size $freeAfter)) -ForegroundColor DarkGray
    if ($null -ne $freeBefore -and -not $DryRun) {
        Write-Host ('  Tambahan ruang bebas : {0}' -f (Format-Size ([Math]::Max(0, $freeAfter - $freeBefore)))) -ForegroundColor Green
    }
}
Write-Host '  Folder media/asset, data/state, data/cache, dan job FAILED/ERROR tidak disentuh.' -ForegroundColor DarkGray
Write-Host ''
exit 0
