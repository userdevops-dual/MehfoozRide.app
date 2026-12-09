@echo off
title MehfoozRide - Fix Connection
set ADB=%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe
echo.
echo  Mehfooz Ride - phone/emulator ko laptop se dobara jod rahe hain...
echo.
if not exist "%ADB%" (
  echo  [!!] Android SDK nahi mila: %ADB%
  echo       Is laptop par Android Studio install karein.
  echo.
  pause
  exit /b 1
)
"%ADB%" start-server >nul 2>&1
set FOUND=0
for /f "skip=1 tokens=1,2" %%a in ('"%ADB%" devices') do (
  if "%%b"=="device" (
    set FOUND=1
    "%ADB%" -s %%a reverse tcp:5000 tcp:5000 >nul 2>&1
    "%ADB%" -s %%a reverse tcp:8081 tcp:8081 >nul 2>&1
    "%ADB%" -s %%a shell am force-stop com.testapp2 >nul 2>&1
    "%ADB%" -s %%a shell am start -a android.intent.action.VIEW -d "exp+mehfoozride://expo-development-client/?url=http%%3A%%2F%%2Flocalhost%%3A8081" com.testapp2 >nul 2>&1
    echo  [OK] %%a  jod diya aur app khol di
  )
)
if "%FOUND%"=="0" (
  echo  [!!] Koi phone ya emulator nahi mila.
  echo       - Phone ka USB cable check karein, phone par "Allow USB debugging" aaye to Allow dabayein
  echo       - Emulator band ho to Android Studio se chalayein
)
echo.
netstat -ano | findstr ":5000 " | findstr LISTENING >nul && (echo  [OK] Backend chal raha hai) || (echo  [!!] Backend BAND hai - "Start Mehfooz Ride" chalayein)
netstat -ano | findstr ":8081 " | findstr LISTENING >nul && (echo  [OK] Metro chal raha hai) || (echo  [!!] Metro BAND hai - "Start Mehfooz Ride" chalayein)
echo.
pause
