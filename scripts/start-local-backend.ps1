[CmdletBinding()]
param(
    [switch]$SkipModelCheck
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$baseEnvFile = Join-Path $root ".env"
if (-not (Test-Path $baseEnvFile)) {
    Copy-Item (Join-Path $root ".env.example") $baseEnvFile
    Write-Host "Created .env from .env.example for the app's build-time tenant configuration."
}

if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
    throw "Bun was not found. Install Bun 1.4+ and reopen PowerShell."
}

$envFile = Join-Path $root ".env.local"
if (-not (Test-Path $envFile)) {
    Copy-Item (Join-Path $root ".env.local.example") $envFile
    Write-Host "Created .env.local. Review the local model URL and model name before continuing."
}

$appEnvFile = Join-Path $root "app/.env.local"
if (-not (Test-Path $appEnvFile)) {
    Copy-Item (Join-Path $root "app/.env.local.example") $appEnvFile
    Write-Host "Created app/.env.local with the local API proxy and CopilotKit runtime settings."
}

Get-Content $envFile | ForEach-Object {
    $line = $_.Trim()
    if (-not $line -or $line.StartsWith("#") -or $line -notmatch "^([A-Za-z_][A-Za-z0-9_]*)=(.*)$") { return }
    $key = $Matches[1]
    $value = $Matches[2].Trim().Trim('"').Trim("'")
    [Environment]::SetEnvironmentVariable($key, $value, "Process")
}

$baseUrl = $env:LOCAL_LLM_BASE_URL
if (-not $baseUrl) { $baseUrl = "http://127.0.0.1:52072/v1" }
$model = $env:LOCAL_LLM_MODEL
if (-not $model) { $model = "phi-4" }

if (-not $env:LOCAL_BACKEND_HOST) { $env:LOCAL_BACKEND_HOST = "127.0.0.1" }
if (-not $env:LOCAL_BACKEND_PORT) { $env:LOCAL_BACKEND_PORT = "3210" }
if (-not $SkipModelCheck) {
    $modelResponse = $null
    try {
        $modelResponse = Invoke-RestMethod -Uri "$($baseUrl.TrimEnd('/'))/models" -TimeoutSec 5
    }
    catch {
        Write-Warning "Could not reach $baseUrl/models. Backend will start, but model requests will fail until the local model server is available."
    }
    if ($null -ne $modelResponse) {
        $availableModels = @($modelResponse.data | ForEach-Object { $_.id } | Where-Object { $_ })
        if ($availableModels.Count -gt 0) {
            if ($availableModels -notcontains $model) {
                throw "LOCAL_LLM_MODEL '$model' is not available. Set it to an exact ID from $baseUrl/models. Available IDs: $($availableModels -join ', ')"
            }
            Write-Host "Verified model ID: $model"
        }
        else {
            Write-Warning "The endpoint responded but did not return OpenAI-compatible data[].id model IDs; model selection could not be verified."
        }
    }
}

Write-Host "Starting OpenBot local backend on $($env:LOCAL_BACKEND_HOST):$($env:LOCAL_BACKEND_PORT)"
Write-Host "Model: $model"
Write-Host "Press Ctrl+C to stop."
& bun run local-backend/server.ts
if ($LASTEXITCODE -ne 0) {
    throw "Local backend exited with code $LASTEXITCODE."
}
