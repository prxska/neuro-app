[CmdletBinding()]
param(
    [string]$Artifacts = 'C:\Neuro\neuroflex-onnx-artifacts',
    [int]$Port = 8000,
    [ValidateRange(1, 256)]
    [int]$Threads = 4,
    [switch]$NoTailscale,
    [switch]$LocalOnly
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Artifacts = (Resolve-Path -LiteralPath $Artifacts).Path
$source = Join-Path $Artifacts 'source\neuroflex-scenes-v1-merged-fp16'
$model = Join-Path $Artifacts 'modelo_qwen_onnx_int8'
$python = Join-Path $Artifacts 'venv\Scripts\python.exe'
$log = Join-Path $Artifacts 'ai-api.log'
$errorLog = Join-Path $Artifacts 'ai-api-error.log'
$api = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\scripts\ai_api.py')).Path

foreach ($required in @($source, $model, $python, $api)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "Falta el artefacto requerido: $required"
    }
}
if ($Port -lt 1024 -or $Port -gt 65535) {
    throw 'El puerto debe estar entre 1024 y 65535.'
}
if ($LocalOnly -and $NoTailscale) {
    throw 'Usa -LocalOnly o -NoTailscale, no ambos.'
}

$arguments = @(
    $api,
    '--model-dir', $source,
    '--onnx-dir', $model,
    '--port', $Port,
    '--threads', $Threads
)
if ($LocalOnly) {
    $arguments += '--allow-loopback-dev'
}

Write-Host "Iniciando la API ONNX en http://127.0.0.1:$Port ..."
$process = Start-Process -FilePath $python -ArgumentList $arguments -PassThru `
    -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError $errorLog

$health = "http://127.0.0.1:$Port/health"
$ready = $false
for ($attempt = 1; $attempt -le 120; $attempt++) {
    if ($process.HasExited) {
        throw "La API terminó durante el arranque. Revisa $errorLog"
    }
    try {
        $response = Invoke-RestMethod -Uri $health -TimeoutSec 2
        if ($response.status -eq 'ready') {
            $ready = $true
            break
        }
    } catch {
        # El modelo todavía está cargando.
    }
    Start-Sleep -Seconds 2
}
if (-not $ready) {
    throw "La API no respondió en $health. Revisa $errorLog"
}

Write-Host "Modelo cargado. PID: $($process.Id). Logs: $log"
if ($NoTailscale) {
    Write-Host 'Tailscale Serve no se configuró (-NoTailscale).'
    exit 0
}
if ($LocalOnly) {
    Write-Host 'Modo sólo navegador local habilitado; la API permanece enlazada a 127.0.0.1.'
    Write-Host "Configura EXPO_PUBLIC_AI_API_URL=http://127.0.0.1:$Port"
    exit 0
}

$tailscale = Get-Command tailscale -ErrorAction SilentlyContinue
if (-not $tailscale) {
    $candidate = 'C:\Program Files\Tailscale\tailscale.exe'
    if (Test-Path -LiteralPath $candidate) {
        $tailscale = Get-Item -LiteralPath $candidate
    }
}
if (-not $tailscale) {
    Write-Warning 'Tailscale no está instalado o no está en PATH. Instálalo o usa -NoTailscale.'
    exit 0
}

& tailscale serve --bg $Port
if ($LASTEXITCODE -ne 0) {
    throw 'tailscale serve falló. Revisa que Tailscale esté conectado y que HTTPS esté habilitado en la tailnet.'
}
& tailscale serve status
Write-Host 'Copia la URL HTTPS de Tailscale en EXPO_PUBLIC_AI_API_URL.'
