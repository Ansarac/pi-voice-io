# Changelog

## [Unreleased]

- `install-autostart.ps1`: the logon task runs `start-hidden.js` with `//E:JScript`, so the
  relay starts on a Windows PC whose `.js` file association is changed or empty.

## [0.1.1] - 2026-12-03

- `/speak voices` asks the relay when the relay plays the lines (in an SSH session, or
  locally while it runs), instead of a TTS server the remote machine may not reach.

## [0.1.0] - 2026-12-03

- First release: dictate (Gemini via pi, or OpenAI-compatible transcription), speak
  (OpenAI-compatible TTS), the voice relay for pi sessions over SSH, and a self-hosted
  Qwen3-TTS server.
