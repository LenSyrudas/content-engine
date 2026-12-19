@echo off
setlocal
echo Running Content Engine one-click setup...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1"
echo.
if errorlevel 1 (
    echo Setup did not complete. See messages above.
) else (
    echo Setup finished. See the message above for what to do next.
)
pause