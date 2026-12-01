@echo off
title Sign Your PDF
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0engine\start.ps1"
if errorlevel 1 pause
