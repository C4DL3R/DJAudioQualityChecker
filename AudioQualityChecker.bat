@echo off
rem Double-click to open the GUI. Drag files/folders onto this .bat to analyse them right away.
set "HERE=%~dp0"
set "PY=%HERE%.venv\Scripts\pythonw.exe"
if not exist "%PY%" set "PY=pythonw"
start "" "%PY%" "%HERE%aqc_gui.py" %*
