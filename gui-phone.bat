@echo off
title UAP AnalyticsBot GUI - phone
cd /d "%~dp0"
echo =====================================================
echo Launching UAP AnalyticsBot GUI for your phone...
echo Close this window or press Ctrl+C to stop it.
echo =====================================================
node src\gui\server.js --phone --make-password
pause
