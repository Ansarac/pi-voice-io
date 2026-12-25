# Changelog

## [Unreleased]

- Dictation now reports a Gemini `SAFETY` finish as a block and tries the configured
  fallback, instead of treating the response as silence or returning partial text.

- `/dictate <file>` transcribes an audio or video file into the editor, with path
  completion. Long files go in pieces of at most 5 minutes, each cut in a pause. It also
  works in an SSH session without the relay, where recording does not.

- `install-autostart.ps1`: the logon task runs `start-hidden.js` with `//E:JScript`, so the
  relay starts on a Windows PC whose `.js` file association is changed or empty.

## [0.1.1] - 2026-12-03

- `/speak voices` asks the relay when the relay plays the lines (in an SSH session, or
  locally while it runs), instead of a TTS server the remote machine may not reach.

## [0.1.0] - 2026-12-03

- First release: dictate (Gemini via pi, or OpenAI-compatible transcription), speak
  (OpenAI-compatible TTS), the voice relay for pi sessions over SSH, and a self-hosted
  Qwen3-TTS server.
