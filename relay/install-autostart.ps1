# Sets up the voice relay on this Windows PC: the token (a new random one unless the user
# variable PI_VOICE_TOKEN exists) and a logon task, pi-voice-relay, that runs the relay hidden
# and restarts it after a crash (start-hidden.js). Starts it now and checks that it answers.
# Run again after moving this directory or updating the package: it stops the running relay
# first. -Remove stops it and unregisters the task; the token stays. -Firewall (from an
# elevated PowerShell) also adds an inbound rule for the port.
# Needs the user variable PI_TTS_URL, and node (>= 22.18), ffmpeg and ffplay on PATH.
param([switch]$Remove, [switch]$Firewall)
$ErrorActionPreference = 'Stop'
$name = 'pi-voice-relay'
$port = if ($env:PI_VOICE_RELAY_PORT) { [int]$env:PI_VOICE_RELAY_PORT } else { 8766 }

function Stop-Relay {
	Get-CimInstance Win32_Process |
		Where-Object { $_.Name -in 'node.exe', 'wscript.exe' -and $_.CommandLine -and $_.CommandLine.Contains($PSScriptRoot) } |
		ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Remove) {
	Stop-Relay
	Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
	Write-Output "removed $name"
	return
}

if ($Firewall) {
	Remove-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
	New-NetFirewallRule -DisplayName $name -Direction Inbound -Protocol TCP -LocalPort $port `
		-Profile Domain, Private -Action Allow | Out-Null
	Write-Output "firewall: inbound TCP $port allowed (Domain, Private)"
}

if (-not [Environment]::GetEnvironmentVariable('PI_TTS_URL', 'User')) { throw 'set the user variable PI_TTS_URL first' }
$token = [Environment]::GetEnvironmentVariable('PI_VOICE_TOKEN', 'User')
if (-not $token) {
	$bytes = New-Object byte[] 24
	[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
	$token = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
	[Environment]::SetEnvironmentVariable('PI_VOICE_TOKEN', $token, 'User')
	Write-Output 'created PI_VOICE_TOKEN (user variable); give it to the other machines with setup-remote.sh'
}

$node = (Get-Command node).Source
$launcher = Join-Path $PSScriptRoot 'start-hidden.js'
$relay = Join-Path $PSScriptRoot 'relay.ts'
$log = Join-Path $env:LOCALAPPDATA 'pi-voice-relay.log'

Stop-Relay
# //E:JScript names the engine: wscript otherwise picks it by the .js file association, which
# security tools or editors may change (an empty HKCU .js leaves wscript stuck on a hidden error).
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//E:JScript //nologo `"$launcher`" `"$node`" `"$relay`" `"$log`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $name

Start-Sleep -Seconds 3
try {
	$request = [Net.WebRequest]::Create("http://127.0.0.1:$port/health")
	$request.Proxy = $null
	$request.Headers.Add('Authorization', "Bearer $token")
	$request.GetResponse().Close()
	Write-Output "$name is running on port $port; log: $log"
} catch {
	Write-Output "$name does not answer on port $port; see $log"
	exit 1
}
