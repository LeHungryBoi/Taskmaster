param(
    [switch]$InstallStartup,
    [switch]$UninstallStartup,
    [int]$RemotePort = 18080,
    [int]$LocalPort = 1234,
    [int]$SshPort = 222,
    [string]$CuteboiHost = "eating-shits.dynv6.net",
    [string]$CuteboiUser = "fatty",
    [string]$LmsExe = $env:LMS_EXE
)

# Keeps an outbound-only SSH reverse tunnel from this Windows PC to cuteboi alive.
# - Windows initiates the connection to cuteboi's public domain; cuteboi never needs
#   to resolve or reach this PC, and this PC's LAN IP is irrelevant.
# - Uses cuteboi's DNS name (not a hardcoded LAN IP); the LAN IP can change freely.
# - No Tailscale, no DDNS-Go on Windows, no inbound firewall ports opened on Windows.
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

if (-not $LmsExe) {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA "LM Studio\resources\app\.webpack\lms.exe"),
        "D:\AI\LM Studio\resources\app\.webpack\lms.exe"
    )
    $LmsExe = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}

while ($true) {
    try {
        # Ensure LM Studio local server is running on 127.0.0.1 (never 0.0.0.0).
        $listening = Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue |
            Where-Object { $_.LocalAddress -eq "127.0.0.1" }
        if (-not $listening -and $LmsExe -and (Test-Path $LmsExe)) {
            & $LmsExe server start --port $LocalPort --bind 127.0.0.1 2>&1 | Out-Null
            Start-Sleep -Seconds 3
        }

        $sshArgs = @(
            "-N", "-T",
            "-R", "127.0.0.1:${RemotePort}:127.0.0.1:${LocalPort}",
            "-p", "$SshPort",
            "-o", "BatchMode=yes",
            "-o", "StrictHostKeyChecking=accept-new",
            "-o", "ConnectTimeout=10",
            "-o", "ServerAliveInterval=25",
            "-o", "ServerAliveCountMax=3",
            "-o", "ExitOnForwardFailure=yes",
            "${CuteboiUser}@${CuteboiHost}"
        )
        & ssh.exe @sshArgs 2>&1 | Out-Null
    } catch {
        # keep loop alive on unexpected errors
    }
    Start-Sleep -Seconds 5
}
