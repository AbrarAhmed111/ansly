# Start the local SearXNG for Find Direct Contact on http://127.0.0.1:8888 (Windows, no Docker).
# Expects a SearXNG checkout in <dir>\src, a virtualenv in <dir>\.venv and settings in <dir>\settings.yml.
# Leave this terminal open while you use Ansly; Ctrl+C stops SearXNG.
#   powershell -ExecutionPolicy Bypass -File llm\searxng\start-local.ps1
param([string]$Dir = "$HOME\ansly-searxng")

$python = Join-Path $Dir ".venv\Scripts\python.exe"
if (-not (Test-Path $python)) {
    Write-Error "SearXNG is not installed in $Dir (missing $python)."
    exit 1
}
$env:SEARXNG_SETTINGS_PATH = Join-Path $Dir "settings.yml"
Push-Location (Join-Path $Dir "src")
try {
    & $python -m searx.webapp
} finally {
    Pop-Location
}
