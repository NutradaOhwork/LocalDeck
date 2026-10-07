@echo off
setlocal
cd /d "%~dp0"
call npm run start:prod
if errorlevel 1 pause
