@echo off
setlocal EnableExtensions
title Affiliate Clipper Suite - Launcher
cd /d "%~dp0"

rem ============================================================
rem  Affiliate Clipper Suite - Jalankan API (4000) + Web (5173)
rem  Cache npm, temp, media, dan state tetap di Drive D.
rem ============================================================
set "API_HOST=127.0.0.1"
set "API_PORT=4000"
set "WEB_PORT=5173"
set "TEMP=%CD%\data\temp"
set "TMP=%CD%\data\temp"
set "TMPDIR=%CD%\data\temp"
if not exist "%CD%\data\temp" mkdir "%CD%\data\temp" >nul 2>&1

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js tidak ditemukan di PATH. Pasang Node.js 20.12+ lalu coba lagi.
  pause
  exit /b 1
)

if not exist "%CD%\node_modules\vite\bin\vite.js" (
  echo [INFO] Dependensi belum lengkap. Menjalankan npm install dengan cache Drive D...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install gagal. Periksa koneksi internet / file .npmrc.
    pause
    exit /b 1
  )
)

echo ============================================================
echo  Affiliate Clipper Suite - start-suite.bat
echo  Backend API  : http://127.0.0.1:4000  (port 4000)
echo  Frontend Web : http://localhost:5173  (port 5173)
echo  Health check : http://127.0.0.1:4000/api/health
echo ============================================================
echo.

netstat -ano | findstr /C:":4000 " | findstr /I "LISTENING" >nul 2>&1
if not errorlevel 1 echo [PERINGATAN] Port 4000 sudah dipakai proses lain. Tutup proses lama bila API baru tidak merespons.
netstat -ano | findstr /C:":5173 " | findstr /I "LISTENING" >nul 2>&1
if not errorlevel 1 echo [PERINGATAN] Port 5173 sudah dipakai proses lain (mungkin Vite sesi lama). Tutup dulu agar UI terbaru yang tampil.
echo.

echo [1/3] Menjalankan Backend API di port 4000...
start "Affiliate Clipper API (4000)" /D "%CD%" cmd /k "npm run start -w @affiliate-clipper/api"
ping -n 3 127.0.0.1 >nul

echo [2/3] Menjalankan Frontend Web (Vite) di port 5173...
start "Affiliate Clipper Web (5173)" /D "%CD%" cmd /k "npm run dev -w @affiliate-clipper/web"

echo [3/3] Menunggu Web siap lalu membuka browser ke http://localhost:5173 ...
powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "$deadline=(Get-Date).AddSeconds(30); while((Get-Date) -lt $deadline){ try { $c=New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1',5173); $c.Close(); exit 0 } catch { Start-Sleep -Milliseconds 500 } }; exit 0"

start "" "http://localhost:5173"

echo.
echo [SELESAI] Dashboard dibuka di http://localhost:5173
echo           Dua jendela baru (API ^& Web) harus tetap terbuka selama aplikasi dipakai.
echo           Untuk menghentikan layanan, tutup kedua jendela tersebut.
echo.
ping -n 5 127.0.0.1 >nul
endlocal
exit /b 0
