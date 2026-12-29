@echo off
setlocal
set "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER=%~dp0WebView2Fixed"
rem AppContainer read access required by the Fixed Version runtime on Windows 10.
icacls "%WEBVIEW2_BROWSER_EXECUTABLE_FOLDER%" /grant "*S-1-15-2-1:(OI)(CI)(RX)" "*S-1-15-2-2:(OI)(CI)(RX)" >nul
if errorlevel 1 (
    echo Extract the ZIP to a local directory you own.
    pause
    exit /b 1
)
start "" /d "%~dp0." "%~dp0Riffet.exe" %*
