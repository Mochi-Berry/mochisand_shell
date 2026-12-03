param(
    [string]$Exe,
    [string]$ArgLine,
    [string]$Work,
    [int]$TimeoutMs,
    [string]$OutFile,
    [string]$ResultFile
)

# mochisand_shell watchdog.
# Start-Process -PassThru memberi kita Process object => WaitForExit(ms) yang
# benar-benar timed, lalu Kill() per-PID (TIDAK taskkill /IM — itu pernah
# membunuh bot utama di host ini).
$ErrorActionPreference = 'Stop'
$argList = @($ArgLine -split '\s+' | Where-Object { $_ -ne '' })

try {
    $p = Start-Process -FilePath $Exe -ArgumentList $argList -WorkingDirectory $Work `
        -RedirectStandardOutput $OutFile -RedirectStandardError ($OutFile + '.err') `
        -NoNewWindow -PassThru
} catch {
    @{ ok = $false; timedOut = $false; pid = 0; exitCode = -1; error = $_.Exception.Message } |
        ConvertTo-Json -Compress | Set-Content -Path $ResultFile -Encoding ascii
    exit 0
}

$done = $p.WaitForExit($TimeoutMs)
$timedOut = -not $done
if ($timedOut) {
    try { $p.Kill() } catch { }
    try { $p.WaitForExit(2000) | Out-Null } catch { }
}

$code = -1
if ($done) { try { $code = $p.ExitCode } catch { $code = -1 } }

@{ ok = $done; timedOut = $timedOut; pid = $p.Id; exitCode = $code; timeoutMs = $TimeoutMs } |
    ConvertTo-Json -Compress | Set-Content -Path $ResultFile -Encoding ascii
exit 0
