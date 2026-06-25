[CmdletBinding()]
param(
    [string]$TaskName = "FeishuCodexAgent"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$Task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $Task) {
    [pscustomobject]@{
        taskName = $TaskName
        stopped = $false
        reason = "Scheduled task is not registered. If the service is running in the foreground, stop it with Ctrl+C in that terminal."
    } | ConvertTo-Json -Depth 3
    exit 0
}

if ($Task.State -eq "Running") {
    Stop-ScheduledTask -TaskName $TaskName
    Start-Sleep -Seconds 1
    $Task = Get-ScheduledTask -TaskName $TaskName
}

[pscustomobject]@{
    taskName = $TaskName
    stopped = $true
    taskState = [string]$Task.State
    note = "The scheduled task remains registered. Use register_feishu_agent_task.ps1 -RunNow or Task Scheduler to start it again."
} | ConvertTo-Json -Depth 3

