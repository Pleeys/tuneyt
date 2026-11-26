# TuneYT - start lokalny na Windows.
# Za pierwszym razem pobiera potrzebne programy do folderu "tools" (ok. 150 MB), potem startuje od razu.
$ErrorActionPreference = 'Stop'
$Host.UI.RawUI.WindowTitle = 'TuneYT'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$App   = $PSScriptRoot
$Tools = Join-Path $App 'tools'
$Port  = 3000
$Url   = "http://localhost:$Port"
New-Item -ItemType Directory -Force -Path $Tools | Out-Null

function Write-Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }

# Juz dziala? To tylko otworz przegladarke.
try {
  Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 "$Url/api/library" | Out-Null
  Write-Host "TuneYT juz dziala - otwieram przegladarke."
  Start-Process $Url
  exit 0
} catch { }

function Get-Zip($url, $name) {
  $zip = Join-Path $env:TEMP "tuneyt-$name.zip"
  $dst = Join-Path $env:TEMP "tuneyt-$name"
  Invoke-WebRequest -UseBasicParsing $url -OutFile $zip
  if (Test-Path $dst) { Remove-Item -Recurse -Force $dst }
  Expand-Archive -Path $zip -DestinationPath $dst -Force
  Remove-Item $zip
  return $dst
}

# --- Node.js (przenosny, bez instalacji) ---
$node = Join-Path $Tools 'node\node.exe'
if (-not (Test-Path $node)) {
  $sys = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($sys -and ((& $sys.Source -v) -match '^v(1[89]|[2-9]\d)\.')) { $node = $sys.Source }
  else {
    Write-Step 'Pobieram Node.js...'
    $d = Get-Zip 'https://nodejs.org/dist/v22.12.0/node-v22.12.0-win-x64.zip' 'node'
    Move-Item (Join-Path $d 'node-v22.12.0-win-x64') (Join-Path $Tools 'node')
    Remove-Item -Recurse -Force $d
  }
}

# --- yt-dlp ---
$ytdlp = Join-Path $Tools 'yt-dlp.exe'
if (-not (Test-Path $ytdlp)) {
  Write-Step 'Pobieram yt-dlp...'
  Invoke-WebRequest -UseBasicParsing 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe' -OutFile $ytdlp
} else {
  Write-Step 'Aktualizuje yt-dlp...'
  try { & $ytdlp -U 2>&1 | Out-Null } catch { }
}

# --- ffmpeg ---
$ffmpeg = Join-Path $Tools 'ffmpeg.exe'
if (-not (Test-Path $ffmpeg)) {
  Write-Step 'Pobieram ffmpeg...'
  $d = Get-Zip 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip' 'ffmpeg'
  Get-ChildItem -Path $d -Recurse -Include 'ffmpeg.exe','ffprobe.exe' | ForEach-Object { Move-Item $_.FullName $Tools -Force }
  Remove-Item -Recurse -Force $d
}

# --- Deno (yt-dlp potrzebuje go do YouTube) ---
$deno = Join-Path $Tools 'deno.exe'
if (-not (Test-Path $deno)) {
  Write-Step 'Pobieram Deno...'
  $d = Get-Zip 'https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip' 'deno'
  Move-Item (Join-Path $d 'deno.exe') $deno -Force
  Remove-Item -Recurse -Force $d
}

# --- start ---
$env:PATH        = "$Tools;$env:PATH"
$env:HOST        = '127.0.0.1'
$env:PORT        = "$Port"
$env:YTDLP_BIN   = $ytdlp
$env:FFMPEG_BIN  = $ffmpeg
$env:APP_PASSWORD = ''
$env:DOWNLOADS_PER_IP_PER_HOUR = '0'
$env:DOWNLOADS_PER_HOUR = '0'

Write-Host ''
Write-Host "TuneYT: $Url" -ForegroundColor Green
Write-Host 'Zamknij to okno, zeby wylaczyc.'
Write-Host ''
$env:OPEN_BROWSER = '1'
& $node (Join-Path $App 'server.js')
