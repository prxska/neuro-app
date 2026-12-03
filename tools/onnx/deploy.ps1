[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Artifacts,
    [Parameter(Mandatory = $true)]
    [string]$Bucket,
    [string]$Region,
    [string]$StackName = 'neuroflex-onnx-pilot',
    [switch]$AllowUnapprovedModel
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Invoke-Aws {
    param([Parameter(Mandatory = $true)][string[]]$Arguments)
    & aws @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "AWS CLI falló ($LASTEXITCODE): aws $($Arguments -join ' ')"
    }
}

$Artifacts = (Resolve-Path -LiteralPath $Artifacts).Path
$model = Join-Path $Artifacts 'modelo_qwen_onnx_int8'
$source = Join-Path $Artifacts 'source\neuroflex-scenes-v1-merged-fp16'
$zip = Join-Path $Artifacts 'neuroflex-lambda-linux-x86_64.zip'
$template = Join-Path $PSScriptRoot 'lambda.yaml'
$modelManifestPath = Join-Path $model 'manifest.json'
$sourceManifestPath = Join-Path $source 'manifest.json'

foreach ($required in @($model, $source, $zip, $template, $modelManifestPath, $sourceManifestPath)) {
    if (-not (Test-Path -LiteralPath $required)) {
        throw "Falta el artefacto requerido: $required"
    }
}

if (-not $Region) {
    $Region = (& aws configure get region).Trim()
}
if (-not $Region) {
    throw 'Indica -Region o configura una región AWS.'
}

$identity = & aws sts get-caller-identity --region $Region --output json 2>&1
if ($LASTEXITCODE -ne 0) {
    throw "Las credenciales AWS no son válidas. Comprueba aws sts get-caller-identity. Detalle: $identity"
}

$sourceManifest = Get-Content -LiteralPath $sourceManifestPath -Raw | ConvertFrom-Json
if (-not [bool]$sourceManifest.approved_for_deployment -and -not $AllowUnapprovedModel) {
    throw 'El manifiesto del modelo marca approved_for_deployment=false. Usa -AllowUnapprovedModel solo para un piloto explícito.'
}

$modelManifest = Get-Content -LiteralPath $modelManifestPath -Raw | ConvertFrom-Json
if ($modelManifest.precision -ne 'int8-dynamic' -or $modelManifest.model -ne 'model_quantized.onnx') {
    throw 'El directorio indicado no contiene el bundle INT8 esperado.'
}
foreach ($entry in $modelManifest.files.PSObject.Properties) {
    $file = Join-Path $model $entry.Name
    if (-not (Test-Path -LiteralPath $file)) {
        throw "Falta el archivo declarado en manifest.json: $($entry.Name)"
    }
    if ((Get-Item -LiteralPath $file).Length -ne [int64]$entry.Value.size) {
        throw "Tamaño incorrecto para $($entry.Name)"
    }
    $actual = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $entry.Value.sha256) {
        throw "SHA-256 incorrecto para $($entry.Name)"
    }
}
$manifestDigest = (Get-FileHash -LiteralPath $modelManifestPath -Algorithm SHA256).Hash.ToLowerInvariant()
$zipDigest = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
$modelPrefix = "neuroflex/onnx/int8/$manifestDigest"
$zipKey = "neuroflex/code/$zipDigest.zip"

Write-Host "Cuenta/identidad AWS validada."
Write-Host "Subiendo modelo a s3://$Bucket/$modelPrefix/ ..."
Invoke-Aws @('s3', 'sync', $model, "s3://$Bucket/$modelPrefix/", '--region', $Region, '--no-progress', '--only-show-errors')
Write-Host "Subiendo código a s3://$Bucket/$zipKey ..."
Invoke-Aws @('s3', 'cp', $zip, "s3://$Bucket/$zipKey", '--region', $Region, '--only-show-errors')

Write-Host "Desplegando CloudFormation $StackName ..."
Invoke-Aws @(
    'cloudformation', 'deploy',
    '--stack-name', $StackName,
    '--template-file', $template,
    '--region', $Region,
    '--capabilities', 'CAPABILITY_IAM',
    '--parameter-overrides',
    "ArtifactBucket=$Bucket",
    "LambdaZipKey=$zipKey",
    "ModelPrefix=$modelPrefix",
    "ModelManifestSHA256=$manifestDigest"
)
Invoke-Aws @('cloudformation', 'describe-stacks', '--stack-name', $StackName,
    '--region', $Region, '--query', 'Stacks[0].Outputs', '--output', 'table')

Write-Host "Despliegue completado. La primera invocación descargará aproximadamente 4.8 GB desde S3."
