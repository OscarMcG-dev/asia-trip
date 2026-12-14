# Trip.com blocks GitHub's servers, so this runs the full check from this PC and publishes it
# to the "availability" branch that china-stays/live/ reads. Safe to run by hand or on a schedule.
# -Config beijing checks china-stays/beijing-live/stays.json and publishes to the "availability-beijing" branch.
# -Config shsz checks china-stays/shanghai-suzhou-live/stays.json and publishes to the "availability-shsz" branch.
param([ValidateSet('live', 'beijing', 'shsz')][string]$Config = 'live')
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$site = Resolve-Path (Join-Path $here '..\..')
$folder = @{ live = 'live'; beijing = 'beijing-live'; shsz = 'shanghai-suzhou-live' }[$Config]
$branch = @{ live = 'availability'; beijing = 'availability-beijing'; shsz = 'availability-shsz' }[$Config]
$work = Join-Path $env:TEMP $(if ($Config -eq 'live') { 'stays-availability' } else { "stays-availability-$Config" })
$log = Join-Path $work 'last-run.log'
New-Item -ItemType Directory -Force $work | Out-Null
Start-Transcript -Path $log -Force | Out-Null
try {
  Set-Location $site
  # First run for a config: the branch does not exist yet, so start from an empty snapshot.
  try { git fetch -q --depth=1 origin $branch 2>$null } catch {}
  $prev = Join-Path $work 'prev.json'
  try { git show origin/${branch}:availability.json 2>$null | Out-File -Encoding utf8 $prev } catch {}
  if (-not (Get-Content $prev -Raw -ErrorAction SilentlyContinue)) { '{}' | Out-File -Encoding utf8 $prev }
  $out = Join-Path $work 'out'
  if (Test-Path $out) { Remove-Item -Recurse -Force $out }
  New-Item -ItemType Directory $out | Out-Null
  if (-not (Test-Path (Join-Path $here 'node_modules\playwright'))) { Push-Location $here; npm install --no-audit --no-fund; Pop-Location }
  # Own browser copy: Task Scheduler runs could not use the shared %LOCALAPPDATA%\ms-playwright one.
  $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $here '.browsers'
  if (-not (Get-ChildItem $env:PLAYWRIGHT_BROWSERS_PATH -Recurse -Filter 'headless_shell.exe' -ErrorAction SilentlyContinue)) {
    Push-Location $here; npx playwright install chromium-headless-shell; Pop-Location
  }
  node (Join-Path $here 'poll.mjs') (Join-Path $site "china-stays\$folder\stays.json") $prev (Join-Path $out 'availability.json')
  if ($LASTEXITCODE -ne 0) { throw "poll.mjs failed ($LASTEXITCODE)" }
  Set-Location $out
  git init -q -b $branch
  git config user.name 'stays-bot (Oscar PC)'
  git config user.email 'stays-bot@users.noreply.github.com'
  git config core.autocrlf false  # a CRLF warning on stderr would stop the script under ErrorActionPreference=Stop
  git add availability.json
  git commit -qm "Availability (PC) $((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm'))Z"
  git push -qf https://github.com/OscarMcG-dev/asia-trip.git $branch
  if ($LASTEXITCODE -ne 0) { throw "push failed ($LASTEXITCODE)" }
  Write-Output 'published'
} finally { Stop-Transcript | Out-Null }
