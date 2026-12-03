// Started through wscript.exe, which has no window, by the pi-voice-relay logon task
// (install-autostart.ps1): runs the relay with a hidden console and restarts it 5 s after
// it dies, unless it exited with 2 (configuration error or port taken), which a restart
// would not fix. A console program started directly by Task Scheduler would open a window,
// or a tab when Windows Terminal is the default terminal, and closing that tab ends the relay.
// JScript, not VBScript: Windows is retiring VBScript.
//
// Arguments: node.exe, relay.ts, log file.
var args = WScript.Arguments;
var shell = new ActiveXObject("WScript.Shell");
var command = '"' + args(0) + '" "' + args(1) + '" --log "' + args(2) + '"';
for (;;) {
	if (shell.Run(command, 0, true) === 2) break;
	WScript.Sleep(5000);
}
