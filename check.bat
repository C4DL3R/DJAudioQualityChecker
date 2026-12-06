@echo off
rem Command-line checker, e.g.:  check.bat "D:\Music" -v --csv report.csv
set "HERE=%~dp0"
set "PY=%HERE%.venv\Scripts\python.exe"
if not exist "%PY%" set "PY=python"
"%PY%" "%HERE%audio_quality_checker.py" %*
