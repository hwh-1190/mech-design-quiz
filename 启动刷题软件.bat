@echo off
chcp 65001 >nul
title 机械设计跨平台刷题软件
cd /d "%~dp0"

echo ========================================================
echo    正在启动《机械设计》跨平台刷题软件...
echo ========================================================

where python >nul 2>&1
if errorlevel 1 (
    echo [提示] 未检测到 Python，正在直接用浏览器打开离线单文件版...
    start "" "%~dp0机械设计刷题-离线单文件版.html"
    exit /b
)

start "" /b python "%~dp0server.py" 8765
timeout /t 1 /nobreak >nul

set "URL=http://127.0.0.1:8765"
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" (
    start "" "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" --app=%URL%
) else if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" (
    start "" "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" --app=%URL%
) else if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" (
    start "" "%ProgramFiles%\Google\Chrome\Application\chrome.exe" --app=%URL%
) else (
    start "" "%URL%"
)

echo.
echo [已启动] 软件窗口已打开！
echo [手机同步] 保持此窗口运行，用安卓/鸿蒙手机扫码即可实时同步收藏夹和错题本。
echo [提示] 关闭本窗口将停止手机局域网同步服务。
echo.
pause
