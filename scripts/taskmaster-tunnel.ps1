param(
    [switch]$InstallStartup,
    [switch]$UninstallStartup,
    [int]$RemotePort = 18080,
    [int]$LocalPort = 1234,
    [string]$CuteboiHost = "192.168.1.5"
)

# Keeps an outbound-only SSH reverse tunnel from this Windows PC to cuteboi alive.
# - No Tailscale, no DDNS-Go on Windows, no inbound firewall ports opened.
# - Exposes LM Studio (127.0.0.1:LocalPort) ONLY on cuteboi's loopback 127.0.0.1:RemotePort.

$ErrorActionPreference = "Continue"
$taskName = "TaskmasterReverseTunnel"
$scriptPath = $MyInvocation.MyCommand.Path

if ($InstallStartup) {
    # Register for current user at logon (no admin required for user-scoped logon task).
    $arg = "-WindowStyle Hidden -NoProfile -ExecutionPolicy Bypass -File `"$scriptPath`""
    $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
    Write-Output "Installed scheduled task '$taskName' (runs at user logon)."
    exit 0
}

if ($UninstallStartup) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Output "Removed scheduled task '$taskName'."
    exit 0
}

$lmsExe = "D:\AI\LM Studio\resources\app\.webpack\lms.exe"

while ($true) {
    try {
        # Ensure LM Studio local server is running on 127.0.0.1 (never 0.0.0.0).
        $listening = Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue |
            Where-Object { $_.LocalAddress -eq "127.0.0.1" }
        if (-not $listening -and (Test-Path $lmsExe)) {
            & $lmsExe server start --port $LocalPort --bind 127.0.0.1 2>&1 | Out-Null
            Start-Sleep -Seconds 3
        }

        $sshArgs = @(
            "-N", "-T",
            "-R", "127.0.0.1:${RemotePort}:127.0.0.1:${LocalPort}",
            "-p", "222",
            "-o", "BatchMode=yes",
            "-o", "StrictHostKeyChecking=yes",
            "-o", "ConnectTimeout=10",
            "-o", "ServerAliveInterval=25",
            "-o", "ServerAliveCountMax=3",
            "-o", "ExitOnForwardFailure=yes",
            "fatty@$CuteboiHost"
        )
        & ssh.exe @sshArgs 2>&1 | Out-Null
    } catch {
        # keep loop alive on unexpected errors
    }
    Start-Sleep -Seconds 5
}
