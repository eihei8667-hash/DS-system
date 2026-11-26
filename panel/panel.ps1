$ErrorActionPreference = 'Stop'
$file = Join-Path $PSScriptRoot 'panel.local.json'
if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw 'Create panel.local.json from panel.example.json.' }
$config = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
$aliasName = [string]$config.sshHost
if ($aliasName -notmatch '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$') { throw 'Invalid OpenSSH host alias.' }
$localPort = [int]$config.localPort
$remotePort = [int]$config.remotePort
if ($localPort -lt 1024 -or $remotePort -lt 1024 -or $localPort -gt 65535 -or $remotePort -gt 65535) {
    throw 'Ports must be between 1024 and 65535.'
}
$arguments = @('-N', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ConnectTimeout=8',
    '-L', "127.0.0.1:${localPort}:127.0.0.1:${remotePort}", $aliasName)
$ssh = Start-Process -FilePath 'ssh.exe' -ArgumentList $arguments -WindowStyle Hidden -PassThru
try {
    $listening = $false
    for ($check = 0; $check -lt 24; $check++) {
        Start-Sleep -Milliseconds 250
        if ($ssh.HasExited) { throw 'SSH tunnel failed. Verify the alias, host key, and ports.' }
        $owned = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $localPort -State Listen -ErrorAction SilentlyContinue |
            Where-Object { $_.OwningProcess -eq $ssh.Id }
        if ($owned) { $listening = $true; break }
    }
    if (-not $listening) { throw 'SSH did not start its local listener.' }
    Start-Process "http://127.0.0.1:$localPort/"
    Write-Host 'Press Enter to close this SSH tunnel.'
    [void][Console]::ReadLine()
} finally {
    if (-not $ssh.HasExited) { Stop-Process -Id $ssh.Id -ErrorAction SilentlyContinue }
}
