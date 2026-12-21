[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
    foreach ($commandName in @("docker", "bun", "node", "bash")) {
        if (-not (Get-Command $commandName -ErrorAction SilentlyContinue)) {
            throw "Required command '$commandName' was not found. Install Docker Desktop, Bun, Node.js 22.18+, and Git for Windows (Git Bash), then reopen PowerShell."
        }
    }

    if (-not (Test-Path -LiteralPath (Join-Path $repoRoot ".env"))) {
        throw ".env is missing. Run .\scripts\Set-LocalLLM.ps1 first, then complete the Intelligence settings in .env."
    }

    $dockerInfo = & docker info 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "Docker Desktop is not running or the Docker engine is unavailable. Start Docker Desktop and retry."
    }

    $nodeVersion = (& node --version).Trim()
    if ($nodeVersion -notmatch '^v(\d+)\.(\d+)') {
        throw "Unable to determine Node.js version."
    }
    $major = [int]$Matches[1]
    $minor = [int]$Matches[2]
    if (($major -lt 22) -or ($major -eq 22 -and $minor -lt 18)) {
        throw "OpenBot's TypeScript LangGraph engine requires Node.js >=22.18. Detected $nodeVersion."
    }

    Write-Host "Starting OpenBot using the repository's supported scripts/start.sh..."
    & bash (Join-Path $repoRoot "scripts/start.sh")
    if ($LASTEXITCODE -ne 0) {
        throw "OpenBot startup failed with exit code $LASTEXITCODE. Inspect .logs and 'docker compose logs'."
    }
}
finally {
    Pop-Location
}
