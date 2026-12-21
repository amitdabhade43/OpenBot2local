[CmdletBinding()]
param(
    [string]$BaseUrl = "http://host.docker.internal:52072/v1",
    [string]$Model = "local-coder",
    [string]$ApiKey = "local-only",
    [switch]$SkipEndpointCheck
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$envPath = Join-Path $repoRoot ".env"

function Set-EnvValue {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string]$Value,
        [Parameter(Mandatory = $true)][System.Collections.Generic.List[string]]$Lines
    )

    if ($Value.Contains("`r") -or $Value.Contains("`n")) {
        throw "Environment value for $Name cannot contain a newline."
    }

    $pattern = "^\s*(?:#\s*)?" + [regex]::Escape($Name) + "\s*=.*$"
    $replacement = "$Name=$Value"
    $matchIndexes = @()
    for ($i = 0; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i] -match $pattern) { $matchIndexes += $i }
    }

    if ($matchIndexes.Count -gt 0) {
        $Lines[$matchIndexes[0]] = $replacement
        for ($j = $matchIndexes.Count - 1; $j -ge 1; $j--) {
            $Lines.RemoveAt($matchIndexes[$j])
        }
    } else {
        $Lines.Add($replacement)
    }
}

if ([string]::IsNullOrWhiteSpace($BaseUrl) -or $BaseUrl -notmatch '^https?://') {
    throw "BaseUrl must be an http:// or https:// URL ending in /v1."
}
$BaseUrl = $BaseUrl.TrimEnd("/")
if ($BaseUrl -notmatch '/v1$') {
    throw "BaseUrl must include the OpenAI-compatible /v1 path."
}
if ([string]::IsNullOrWhiteSpace($Model)) { throw "Model cannot be empty." }
if ([string]::IsNullOrWhiteSpace($ApiKey)) { throw "ApiKey cannot be empty; use a placeholder for an unauthenticated local endpoint." }

if (-not (Test-Path -LiteralPath $envPath)) {
    Copy-Item -LiteralPath (Join-Path $repoRoot ".env.example") -Destination $envPath
    Write-Host "Created .env from .env.example."
}

if (-not $SkipEndpointCheck) {
    $modelsUri = "$BaseUrl/models"
    try {
        $headers = @{ Authorization = "Bearer $ApiKey" }
        $null = Invoke-RestMethod -Method Get -Uri $modelsUri -Headers $headers -TimeoutSec 8
        Write-Host "Model endpoint responded: $modelsUri"
    } catch {
        Write-Warning "Could not verify $modelsUri. The .env values will still be written."
        Write-Warning "Check the URL, model server, firewall and API key before starting OpenBot."
    }
}

$lines = [System.Collections.Generic.List[string]]::new()
foreach ($line in [System.IO.File]::ReadAllLines($envPath)) { $lines.Add($line) }

Set-EnvValue -Name "BOT_PROVIDER" -Value "openai" -Lines $lines
Set-EnvValue -Name "OPENAI_BASE_URL" -Value $BaseUrl -Lines $lines
Set-EnvValue -Name "OPENAI_API_KEY" -Value $ApiKey -Lines $lines
Set-EnvValue -Name "BOT_MODEL" -Value $Model -Lines $lines
Set-EnvValue -Name "COPILOTKIT_OPENAI_API" -Value "chat" -Lines $lines

# Keep the model endpoint configuration in .env; start.sh maps host-local URLs for containers.
[System.IO.File]::WriteAllLines($envPath, $lines, [System.Text.UTF8Encoding]::new($false))

Write-Host ""
Write-Host "Local model configuration saved to .env:"
Write-Host "  Provider : openai-compatible"
Write-Host "  Base URL : $BaseUrl"
Write-Host "  Model    : $Model"
Write-Host "  API key  : [not displayed]"
Write-Host ""
Write-Host "Next: configure the required CopilotKit Intelligence settings in .env, then run .\scripts\start-local.ps1."
