# Content Engine one-click setup — provisions everything this project needs to run from source.
# Safe to re-run; already-installed components are skipped.
$ErrorActionPreference = 'Stop'

function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Ok($msg) { Write-Host "    $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "    $msg" -ForegroundColor Yellow }
function Fail($msg) { Write-Host "    $msg" -ForegroundColor Red }

function Find-Python {
    # Returns @{ Exe = <string>; Args = <string[]> } or $null. Prefers the 'py -3.12'
    # launcher, then a plain 'python' on PATH, both only if >= 3.12.
    foreach ($item in @(@{ Exe = 'py'; Args = @('-3.12') }, @{ Exe = 'python'; Args = @() })) {
        if (-not (Get-Command $item.Exe -ErrorAction SilentlyContinue)) { continue }
        try {
            $version = & $item.Exe @($item.Args) -c "import sys; print('%d.%d' % sys.version_info[:2])" 2>$null
            if ($version -and [version]$version -ge [version]'3.12') { return $item }
        } catch { }
    }
    return $null
}

function Refresh-Path {
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

# $PSScriptRoot is this script's own folder (setup/); the project root is its parent.
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
Write-Host "Content Engine setup" -ForegroundColor White
Write-Host "Project folder: $root"

# ---------------------------------------------------------------------------
Step "Checking Node.js (needed to build and run the app)"
if ((Get-Command node -ErrorAction SilentlyContinue) -and (Get-Command npm -ErrorAction SilentlyContinue)) {
    Ok ("Node.js " + (& node --version) + " / npm " + (& npm --version))
} else {
    Warn "Node.js was not found. Attempting install via winget (Windows Package Manager)..."
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Fail "winget is not available. Install Node.js 22 LTS manually from https://nodejs.org, then re-run this script."
        exit 1
    }
    & winget install --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
    Refresh-Path
    if (-not ((Get-Command node -ErrorAction SilentlyContinue) -and (Get-Command npm -ErrorAction SilentlyContinue))) {
        Fail "Node.js was not found after install. Close and reopen this terminal, then re-run Setup Content Engine.cmd."
        exit 1
    }
    Ok ("Node.js " + (& node --version) + " installed.")
}

# ---------------------------------------------------------------------------
Step "Checking Python 3.12 (runs the generation engine)"
$python = Find-Python
if ($python) {
    Ok ("Python found: $($python.Exe) $($python.Args -join ' ')".TrimEnd())
} else {
    Warn "Python 3.12+ was not found. Attempting install via winget..."
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Fail "winget is not available. Install Python 3.12 from https://python.org (check 'Add python.exe to PATH'), then re-run this script."
        exit 1
    }
    & winget install --id Python.Python.3.12 --silent --accept-package-agreements --accept-source-agreements
    Refresh-Path
    $python = Find-Python
    if (-not $python) {
        Fail "Python 3.12 was not found after install. Close and reopen this terminal, then re-run Setup Content Engine.cmd."
        exit 1
    }
    Ok "Python installed: $($python.Exe) $($python.Args -join ' ')".TrimEnd()
}

# ---------------------------------------------------------------------------
Step "Installing Python dependencies (Pillow, NumPy, FFmpeg, OpenCV)"
# imageio-ffmpeg bundles a self-contained ffmpeg.exe; the engine auto-discovers it.
& $python.Exe @($python.Args) -m pip install --upgrade pip --quiet
& $python.Exe @($python.Args) -m pip install --quiet numpy pillow imageio-ffmpeg opencv-python-headless
if ($LASTEXITCODE -ne 0) {
    Fail "pip install failed. Check network access, then re-run this script."
    exit 1
}
Ok "Python dependencies installed."

# ---------------------------------------------------------------------------
Step "Installing Node.js dependencies (this project's app)"
& npm install --no-audit --no-fund
if ($LASTEXITCODE -ne 0) {
    Fail "npm install failed. Check network access, then re-run this script."
    exit 1
}
Ok "Node.js dependencies installed."

# ---------------------------------------------------------------------------
Step "Building the studio front-end"
& npm run build
if ($LASTEXITCODE -ne 0) {
    Fail "Front-end build failed. See output above."
    exit 1
}
Ok "Front-end built (dist/)."

# ---------------------------------------------------------------------------
Step "Hardware check"
try {
    $gpus = @(Get-CimInstance Win32_VideoController -ErrorAction Stop | Select-Object -ExpandProperty Name)
    foreach ($gpu in $gpus) { Ok ("GPU: $gpu") }
    if (-not ($gpus | Where-Object { $_ -match 'NVIDIA' })) {
        Warn "No NVIDIA GPU detected. Wan 2.2 cannot run here; use LTX Video with a Vulkan/ROCm ComfyUI build instead."
        Warn "Follow AMD-SETUP.md (or your GPU vendor's ComfyUI guide) before generating video."
    }
} catch {
    Warn "Could not detect GPU(s)."
}

# ---------------------------------------------------------------------------
Write-Host "`nSetup complete." -ForegroundColor Green
Write-Host @"

What to do next:
  1. Start the app:            npm run dev      (opens the address it prints in a browser)
     - or package a double-clickable Windows app:  npm run desktop:dist
       (produces release\ContentEngine-Setup-*.exe - copy that single file to another PC)
  2. Configure a video provider in the app's 'AI provider setup' panel:
     - NVIDIA GPU  : Install DirectML + model  (or Wan 2.2 for CUDA)
     - AMD GPU     : follow AMD-SETUP.md for an external ComfyUI (Vulkan/ROCm)
     - Optional    : Ollama (local writing), Kokoro (local narration) - see README.md
  3. Try a short Draft test first, then scale duration/quality.

Re-running this script is safe - already-installed pieces are skipped.
"@