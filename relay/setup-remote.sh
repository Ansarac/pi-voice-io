#!/usr/bin/env bash
# Gives other machines the relay's token, so pi there speaks and records through this
# computer's relay: PI_VOICE_TOKEN in ~/.profile on Linux and macOS, a user variable on
# Windows. The token is sent on stdin, never on a command line. Run where the relay runs,
# with PI_VOICE_TOKEN set (on Windows, install-autostart.ps1 creates it as a user variable,
# which is read from the registry if the shell does not have it yet).
# pi sessions already open on a host need a restart to pick it up.
#
#   relay/setup-remote.sh host1 host2 ...
set -euo pipefail

[[ $# -gt 0 ]] || { echo "usage: $0 host..." >&2; exit 2; }
token="${PI_VOICE_TOKEN:-}"
if [[ -z "$token" ]] && command -v reg >/dev/null; then
	token="$(MSYS2_ARG_CONV_EXCL='*' reg query 'HKCU\Environment' /v PI_VOICE_TOKEN 2>/dev/null |
		tr -d '\r' | awk '$1 == "PI_VOICE_TOKEN" { print $3 }')"
fi
[[ -n "$token" ]] || { echo "PI_VOICE_TOKEN is not set here" >&2; exit 1; }

ssh_opts=(-o BatchMode=yes -o ConnectTimeout=15)
posix_script="token=\$(cat)
touch ~/.profile
sed -i.bak '/^export PI_VOICE_TOKEN=/d' ~/.profile && rm -f ~/.profile.bak
echo \"export PI_VOICE_TOKEN=\$token\" >>~/.profile
echo ok"
windows_script="\$t = [Console]::In.ReadLine()
[Environment]::SetEnvironmentVariable('PI_VOICE_TOKEN', \$t, 'User')
'ok'"

for h in "$@"; do
	# Prints a number in PowerShell (a Windows host's SSH shell), the literal text under sh.
	probe="$(ssh "${ssh_opts[@]}" "$h" 'echo $PSVersionTable.PSVersion.Major' </dev/null 2>/dev/null | tr -d '\r')" ||
		{ echo "$h: unreachable"; continue; }
	if [[ "$probe" =~ ^[0-9]+$ ]]; then
		encoded="$(printf '%s' "$windows_script" | iconv -t UTF-16LE | base64 | tr -d '\n')"
		# stderr carries PowerShell's CLIXML progress noise; the state line tells success.
		state="$(ssh "${ssh_opts[@]}" "$h" "powershell -NoProfile -EncodedCommand $encoded" <<<"$token" 2>/dev/null | tr -d '\r')"
	else
		encoded="$(printf '%s' "$posix_script" | base64 | tr -d '\n')"
		state="$(ssh "${ssh_opts[@]}" "$h" "bash -c \"\$(echo $encoded | base64 -d)\"" <<<"$token")"
	fi
	if [[ "$state" == ok ]]; then echo "$h: token set"; else echo "$h: failed: $state"; fi
done
