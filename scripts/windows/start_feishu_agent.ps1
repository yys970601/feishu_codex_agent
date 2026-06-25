[CmdletBinding()]
param(
    [Alias("RepositoryRoot")]
    [string]$AgentRoot,
    [string]$ConfigPath,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Resolve-AbsolutePath {
    param([Parameter(Mandatory = $true)][string]$PathValue)
    return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($PathValue)
}

function Resolve-ConfigRelativePath {
    param(
        [Parameter(Mandatory = $true)][string]$ConfigFilePath,
        [Parameter(Mandatory = $true)][string]$PathValue
    )

    if ([System.IO.Path]::IsPathRooted($PathValue)) {
        return (Resolve-AbsolutePath -PathValue $PathValue)
    }

    $ConfigDirectory = Split-Path -Parent $ConfigFilePath
    return [System.IO.Path]::GetFullPath((Join-Path $ConfigDirectory $PathValue))
}

$ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $AgentRoot) {
    $AgentRoot = (Resolve-Path (Join-Path $ScriptRoot "..\..")).Path
}
if (-not $ConfigPath) {
    $ConfigPath = Join-Path $AgentRoot "config\\feishu_agent.json"
}

$AgentRoot = Resolve-AbsolutePath -PathValue $AgentRoot
$ConfigPath = Resolve-AbsolutePath -PathValue $ConfigPath
$ServiceScript = Join-Path $AgentRoot "src\\main.mjs"

if (-not (Test-Path -LiteralPath $ConfigPath)) {
    throw "Feishu agent config not found: $ConfigPath"
}

if (-not (Test-Path -LiteralPath $ServiceScript)) {
    throw "Feishu agent script not found: $ServiceScript"
}

$Config = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
$ConfiguredLogDir = $null
if ($Config.PSObject.Properties.Name -contains "logging" -and $Config.logging.PSObject.Properties.Name -contains "logDir") {
    $ConfiguredLogDir = $Config.logging.logDir
}
$LogDir = if ($ConfiguredLogDir) { Resolve-ConfigRelativePath -ConfigFilePath $ConfigPath -PathValue $ConfiguredLogDir } else { Join-Path $AgentRoot "logs" }
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null

$LogFile = Join-Path $LogDir ("service-host-{0}.log" -f (Get-Date -Format "yyyyMMdd"))
$NodeCommand = (Get-Command node).Source
$Arguments = @(
    $ServiceScript,
    "--config",
    $ConfigPath
)

if ($DryRun) {
    [pscustomobject]@{
        AgentRoot = $AgentRoot
        ConfigPath = $ConfigPath
        ServiceScript = $ServiceScript
        LogDir = $LogDir
        LogFile = $LogFile
        NodeCommand = $NodeCommand
        Arguments = $Arguments
    } | ConvertTo-Json -Depth 4
    exit 0
}

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $Utf8NoBom
[Console]::InputEncoding = $Utf8NoBom
$OutputWriter = New-Object System.IO.StreamWriter($LogFile, $true, $Utf8NoBom)
$OutputWriter.AutoFlush = $true
try {
    & $NodeCommand @Arguments 2>&1 | ForEach-Object {
        $OutputWriter.WriteLine([string]$_)
    }
} finally {
    $OutputWriter.Dispose()
}
exit $LASTEXITCODE
