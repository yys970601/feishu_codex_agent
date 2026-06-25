[CmdletBinding()]
param(
    [string]$TaskName = "FeishuCodexAgent",
    [Alias("RepositoryRoot")]
    [string]$AgentRoot,
    [string]$ConfigPath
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
        return [System.IO.Path]::GetFullPath($PathValue)
    }

    $ConfigDirectory = Split-Path -Parent $ConfigFilePath
    return [System.IO.Path]::GetFullPath((Join-Path $ConfigDirectory $PathValue))
}

$ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $AgentRoot) {
    $AgentRoot = (Resolve-Path (Join-Path $ScriptRoot "..\..")).Path
}
if (-not $ConfigPath) {
    $ConfigPath = Join-Path $AgentRoot "config\feishu_agent.json"
}

$AgentRoot = Resolve-AbsolutePath -PathValue $AgentRoot
$ConfigPath = Resolve-AbsolutePath -PathValue $ConfigPath
$ServiceScript = Join-Path $AgentRoot "src\main.mjs"

$LogDir = Join-Path $AgentRoot "logs"
if (Test-Path -LiteralPath $ConfigPath) {
    $Config = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($Config.PSObject.Properties.Name -contains "logging" -and $Config.logging.PSObject.Properties.Name -contains "logDir" -and $Config.logging.logDir) {
        $LogDir = Resolve-ConfigRelativePath -ConfigFilePath $ConfigPath -PathValue $Config.logging.logDir
    }
}

$RuntimeStatusFile = Join-Path $LogDir "runtime-status.json"
$RuntimeStatus = $null
if (Test-Path -LiteralPath $RuntimeStatusFile) {
    try {
        $RuntimeStatus = Get-Content -LiteralPath $RuntimeStatusFile -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        $RuntimeStatus = @{ error = "runtime status is not valid JSON"; path = $RuntimeStatusFile }
    }
}

$Task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
$TaskInfo = $null
if ($Task) {
    $TaskInfo = Get-ScheduledTaskInfo -TaskName $TaskName
}

$LatestLog = $null
if (Test-Path -LiteralPath $LogDir) {
    $LogFiles = @(Get-ChildItem -LiteralPath $LogDir -Filter "*.log" -File |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1 Name, FullName, Length, LastWriteTime)
    if ($LogFiles.Count -gt 0) {
        $LatestLog = $LogFiles[0]
    }
}

$NodeProcesses = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($ServiceScript) } |
    Select-Object ProcessId, CommandLine)

[pscustomobject]@{
    taskName = $TaskName
    taskRegistered = [bool]$Task
    taskState = if ($Task) { [string]$Task.State } else { "NotRegistered" }
    taskLastRunTime = if ($TaskInfo) { $TaskInfo.LastRunTime } else { $null }
    taskLastTaskResult = if ($TaskInfo) { $TaskInfo.LastTaskResult } else { $null }
    agentRoot = $AgentRoot
    configPath = $ConfigPath
    logDir = $LogDir
    latestLog = $LatestLog
    runtimeStatusFile = $RuntimeStatusFile
    runtimeStatusExists = Test-Path -LiteralPath $RuntimeStatusFile
    runtimeStatus = $RuntimeStatus
    matchingNodeProcesses = $NodeProcesses
} | ConvertTo-Json -Depth 8
