# Mehfooz Ride - one-click start for laptop + phone + emulator
# Starts the backend (port 5000) and Metro (port 8081) if they are not already
# running, then keeps every connected Android device (USB phone or emulator)
# wired up: adb reverse for 5000/8081 and opens the app straight into the
# project - no "Development servers" screen. Unplug/replug the phone and it is
# set up again automatically. Close this window to stop the watcher (the
# backend and Metro windows keep running).

$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
$adb  = Join-Path $env:LOCALAPPDATA 'Android\Sdk\platform-tools\adb.exe'
$pkg  = 'com.testapp2'
$link = 'exp+mehfoozride://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081'

function Test-Port($port) {
  [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
}

Write-Host "Mehfooz Ride starter" -ForegroundColor Magenta
# --- Checks for a new laptop ---
$problems = @()
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { $problems += "Node.js installed nahi hai. https://nodejs.org se LTS version install karein." }
if (-not (Test-Path $adb)) { $problems += "Android Studio / Android SDK nahi mila ($adb). Android Studio install karein." }
if (-not (Test-Path (Join-Path $root 'backend\.env'))) { $problems += "backend\.env file missing hai (database ka password isi mein hai). Purane laptop se copy karein." }
if (-not (Test-Path (Join-Path $root '.env'))) { $problems += "Project folder mein .env file missing hai. Purane laptop se copy karein." }
if ($problems.Count) {
  Write-Host ""; Write-Host "Pehle ye theek karein:" -ForegroundColor Red
  $problems | ForEach-Object { Write-Host "  - $_" -ForegroundColor Yellow }
  Read-Host "Enter dabayein"; exit 1
}
# first run on a new laptop: install packages
foreach ($dir in @($root, (Join-Path $root 'backend'))) {
  if (-not (Test-Path (Join-Path $dir 'node_modules'))) {
    Write-Host "[..] Pehli baar: packages install ho rahe hain in $dir (internet chahiye, kuch minute lagenge)" -ForegroundColor Cyan
    Push-Location $dir; npm install; Pop-Location
  }
}

# 1. Backend
if (Test-Port 5000) { Write-Host "[ok] Backend already running on port 5000" -ForegroundColor Green }
else {
  Write-Host "[..] Starting backend (port 5000) in a new window"
  Start-Process powershell -ArgumentList '-NoExit', '-Command', "`$host.UI.RawUI.WindowTitle='MehfoozRide BACKEND'; Set-Location '$root\backend'; npm start"
}

# 2. Metro (JavaScript bundler for the app)
if (Test-Port 8081) { Write-Host "[ok] Metro already running on port 8081" -ForegroundColor Green }
else {
  Write-Host "[..] Starting Metro (port 8081) in a new window"
  Start-Process powershell -ArgumentList '-NoExit', '-Command', "`$host.UI.RawUI.WindowTitle='MehfoozRide METRO'; Set-Location '$root'; npx expo start --dev-client --port 8081"
}

Write-Host "[..] Waiting for backend and Metro..."
for ($i = 0; $i -lt 90 -and -not ((Test-Port 5000) -and (Test-Port 8081)); $i++) { Start-Sleep 2 }
if ((Test-Port 5000) -and (Test-Port 8081)) { Write-Host "[ok] Backend and Metro are up" -ForegroundColor Green }
else { Write-Host "[!!] Backend or Metro did not start - check their windows for errors." -ForegroundColor Yellow }

# 3. Keep devices connected
Write-Host ""
Write-Host "Watching for phones/emulators. Plug in the phone (USB debugging ON)." -ForegroundColor Cyan
Write-Host "Keep this window open. Close it when you are done."
& $adb start-server | Out-Null
$ready = @{}
while ($true) {
  $devices = & $adb devices | Select-String "`tdevice$" | ForEach-Object { ($_ -split "`t")[0] }
  foreach ($d in $devices) {
    $rev = (& $adb -s $d reverse --list) -join ' '
    $wired = $rev -match 'tcp:5000' -and $rev -match 'tcp:8081'
    if (-not $wired) {
      & $adb -s $d reverse tcp:5000 tcp:5000 | Out-Null
      & $adb -s $d reverse tcp:8081 tcp:8081 | Out-Null
      Write-Host ("[{0}] {1}: ports linked (5000, 8081)" -f (Get-Date -Format HH:mm:ss), $d) -ForegroundColor Green
    }
    if (-not $ready.ContainsKey($d)) {
      # open the app directly on the project (skips the dev-client launcher)
      & $adb -s $d shell am force-stop $pkg 2>&1 | Out-Null
      & $adb -s $d shell am start -a android.intent.action.VIEW -d $link $pkg 2>&1 | Out-Null
      Write-Host ("[{0}] {1}: Mehfooz Ride opened" -f (Get-Date -Format HH:mm:ss), $d) -ForegroundColor Green
      $ready[$d] = $true
    }
  }
  # forget devices that were unplugged, so they are opened again on replug
  foreach ($k in @($ready.Keys)) { if ($devices -notcontains $k) { $ready.Remove($k); Write-Host ("[{0}] {1}: disconnected" -f (Get-Date -Format HH:mm:ss), $k) -ForegroundColor Yellow } }
  Start-Sleep 4
}
