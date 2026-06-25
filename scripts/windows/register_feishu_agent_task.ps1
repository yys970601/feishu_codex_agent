[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$TaskName = "FeishuCodexAgent",
    [Alias("RepositoryRoot")]
    [string]$AgentRoot,
    [string]$ConfigPath,
    [switch]$RunNow
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Resolve-AbsolutePath {
    param([Parameter(Mandatory = $true)][string]$PathValue)
    return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($PathValue)
}

function Resolve-ShellExecutable {
    $pwsh = Get-Command pwsh -ErrorAction SilentlyContinue
    if ($pwsh) {
        return $pwsh.Source
    }

    $powershell = Get-Command powershell -ErrorAction SilentlyContinue
    if ($powershell) {
        return $powershell.Source
    }

    throw "Cannot resolve pwsh or powershell executable for the scheduled task."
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
$StartScript = Join-Path $AgentRoot "scripts\\windows\\start_feishu_agent.ps1"

if (-not (Test-Path -LiteralPath $StartScript)) {
    throw "Start script not found: $StartScript"
}

if (-not (Test-Path -LiteralPath $ConfigPath)) {
    throw "Feishu agent config not found: $ConfigPath"
}

$PwshCommand = Resolve-ShellExecutable
$CurrentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$Action = New-ScheduledTaskAction -Execute $PwshCommand -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$StartScript`" -AgentRoot `"$AgentRoot`" -ConfigPath `"$ConfigPath`""
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $CurrentUser
$Principal = New-ScheduledTaskPrincipal -UserId $CurrentUser -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 0)
$Description = "Run the standalone Feishu long-session Codex agent service at logon."

if ($PSCmdlet.ShouldProcess($TaskName, "Register or update scheduled task")) {
    Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings -Description $Description -Force | Out-Null
    if ($RunNow) {
        Start-ScheduledTask -TaskName $TaskName
    }
}

[pscustomobject]@{
    TaskName = $TaskName
    User = $CurrentUser
    AgentRoot = $AgentRoot
    StartScript = $StartScript
    ConfigPath = $ConfigPath
    RunNow = [bool]$RunNow
} | ConvertTo-Json -Depth 3
