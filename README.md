# pi-voice-io

Voice for the [pi](https://pi.dev) coding agent:

- **dictate**: press `alt+m`, speak, and the transcript lands in the editor. `enter` sends it
  at once. A native Gemini conversation model can get the audio itself instead of a transcript.
  `/dictate <file>` transcribes an audio or video file the same way.
- **speak**: `/speak` turns speech on, and the agent then says the gist of each reply aloud.
  Code, paths and details stay in the text.
- **relay**: when pi runs on another machine over SSH, it uses the microphone and speakers of
  the computer you sit at, across the LAN.

Backends are configurable:

- **Speech to text**: any Gemini model already configured in pi (Google AI Studio, or Gemini
  behind a gateway), or any OpenAI-compatible `/audio/transcriptions` endpoint (OpenAI, Groq,
  or a local whisper server).
- **Text to speech**: any OpenAI-compatible `/audio/speech` endpoint that streams `pcm`. This
  includes OpenAI itself and the self-hosted Qwen3-TTS server in [`tts-server/`](tts-server/).

Audio is kept in memory and never written to disk.

## Requirements

- pi ≥ 1.7 and Node ≥ 22.18;
- `ffmpeg` and `ffplay` on `PATH`. They record and play the audio. Recording uses DirectShow
  on Windows, PulseAudio/PipeWire on Linux and AVFoundation on macOS (macOS is untested).

## Install

```bash
pi install git:github.com/Ansarac/pi-voice-io
```

This installs both extensions. To load only one of them, use the object form in `settings.json`:

```json
{ "packages": [{ "source": "git:github.com/Ansarac/pi-voice-io", "extensions": ["extensions/dictate.ts"] }] }
```

## Configure

Everything is set through environment variables. Restart pi after changing them.

### Speech to text (dictate)

Pick one of two backends.

**A Gemini model from pi.** Name it as `provider/model-id`. dictate then uses pi's base URL,
headers and key for that provider, so a gateway configured in `models.json` works unchanged.
The model must use the `google-generative-ai` API. dictate calls the native
`generateContent` with the audio inline, because many gateways refuse audio on their
OpenAI-style routes.

```bash
export PI_STT_MODEL=google/gemini-3.5-flash   # pi's Google provider, key in GEMINI_API_KEY
```

**An OpenAI-compatible transcription endpoint.** Setting `PI_STT_URL` selects this backend.

```bash
export PI_STT_URL=https://api.openai.com/v1 PI_STT_API_KEY=sk-... PI_STT_MODEL=gpt-4o-mini-transcribe
# or a local whisper server such as speaches (faster-whisper), whisper.cpp or LocalAI:
export PI_STT_URL=http://localhost:8000/v1 PI_STT_MODEL=Systran/faster-whisper-large-v3
```

| Variable | |
|---|---|
| `PI_STT_MODEL` | Gemini: `provider/model-id` of a pi model. OpenAI: the model name (default `whisper-1`) |
| `PI_STT_URL` | base URL of an OpenAI-compatible server; `/v1` is added when the URL has no path |
| `PI_STT_API_KEY` | its key, if it needs one |
| `PI_STT_FALLBACK_MODEL` | tried once when the model fails, on the same backend |
| `PI_STT_LANGUAGE` | OpenAI backend: the language code, if fixed (e.g. `en`) |
| `PI_STT_PROMPT` | Gemini: replaces the transcription instruction. OpenAI: the vocabulary hint (`prompt`) |
| `PI_STT_THINKING` | Gemini: `thinkingLevel`, e.g. `low`. Thinking tokens are billed |
| `PI_VOICE_MIC` | the microphone. Default: Windows the first DirectShow input, Linux `default`, macOS `0` |
| `PI_DICTATE_SHORTCUT` | default `alt+m` |
| `PI_DICTATE_AUDIO_PROVIDERS` | comma-separated pi providers allowed to receive raw audio on `enter` (still requires a native Gemini API). Unset: any native Gemini provider; empty, `none` or `off`: always transcribe |

On Windows, list the device names with `ffmpeg -list_devices true -f dshow -i dummy`.

Without any speech-to-text configured, dictate still works with a native Gemini conversation
model, because it sends the audio itself (`enter`).

### Text to speech (speak)

```bash
export PI_TTS_URL=http://localhost:8765/v1          # tts-server/, or:
export PI_TTS_URL=https://api.openai.com/v1 PI_TTS_API_KEY=sk-... PI_TTS_MODEL=gpt-4o-mini-tts PI_TTS_VOICE=alloy
```

| Variable | |
|---|---|
| `PI_TTS_URL` | base URL of an OpenAI-compatible server; `/v1` is added when the URL has no path |
| `PI_TTS_API_KEY` | its key, if it needs one |
| `PI_TTS_MODEL` | sent as `model` if set (OpenAI requires it) |
| `PI_TTS_VOICE` | the default voice; default: the server's |

The server must stream `response_format: "pcm"` (24 kHz, 16-bit, mono), as OpenAI does.

TTS and STT requests go through `fetch`, so they use a proxy when Node does
(`NODE_USE_ENV_PROXY`). If you have a proxy, add LAN servers to `NO_PROXY`.

## Use

| | |
|---|---|
| `alt+m` or `/dictate` | start recording; a level meter shows the microphone |
| `alt+m` while recording | stop; the transcript goes into the editor |
| `enter` while recording | stop and send. A native Gemini model gets the audio itself |
| `enter` while transcribing | send as soon as the transcript arrives |
| `esc` | cancel |
| `/dictate <file>` | transcribe an audio or video file (any format ffmpeg reads) into the editor. Tab completes the path; relative to pi's directory. Long files go in pieces of at most 5 min, cut in a pause; `enter` sends the transcript when it arrives, `esc` cancels. Needs `PI_STT_MODEL` or `PI_STT_URL` |
| `/speak` | turn speech on for this session, or off again |
| `/speak on`, `/speak off` | the same, explicitly |
| `/speak [--voice NAME] [--instructions STYLE] <text>` | say a line yourself, to try a voice |
| `/speak voices` | list the server's voices |
| `/speak stop` | stop playback and drop the queue |

While speech is on, the `speak` tool is active, and its guideline asks the agent to say the
gist of each reply when it hands back. Speech is off in new sessions. The on/off state is
stored in the session, so it survives `/reload` and resume, and follows the branch on `/tree`.
Turning speech on or off also adds a note to the conversation, because the model tends to
miss a changed tool guideline mid-session.

## Over SSH: the relay

A pi session started over SSH runs on the remote machine, and that machine's microphone and
speakers are not the ones you use. The relay runs on the computer you sit at. With
`PI_VOICE_TOKEN` set on both sides, the remote pi records and plays through the relay:

```mermaid
flowchart LR
    subgraph remote["remote machine, over SSH"]
        pi["pi + pi-voice-io"]
    end
    subgraph desk["your computer"]
        relay["relay :8766<br/>ffmpeg: microphone<br/>ffplay: speakers"]
    end
    pi -- "POST /speak, POST /record<br/>Bearer PI_VOICE_TOKEN" --> relay
    relay -. "microphone PCM" .-> pi
    relay -- "POST /audio/speech" --> tts["TTS server<br/>PI_TTS_URL"]
    pi -- "transcription" --> stt["STT backend<br/>PI_STT_MODEL or PI_STT_URL"]
```

- The remote pi finds the relay at the SSH client's address, which is the first field of
  `SSH_CONNECTION`, on port 8766. Set `PI_VOICE_RELAY_URL` to override it.
- Transcription runs where pi runs, so the relay needs no access to a model.
- In an SSH session without `PI_VOICE_TOKEN`, the extensions register nothing.
- A local pi uses the relay too while it runs. Lines from all sessions then play one after
  another instead of over each other. Recording holds speech back, and a soft chime marks the
  microphone going live and off. When the relay is not running, a local pi records and plays
  directly.

### Set up the relay

The relay is `relay/relay.ts`. Node runs it directly, with no build step, from the installed
package (`~/.pi/agent/git/github.com/Ansarac/pi-voice-io`) or from a clone. It needs
`PI_VOICE_TOKEN` and `PI_TTS_URL`, and optionally `PI_TTS_*`, `PI_VOICE_MIC`,
`PI_VOICE_RELAY_PORT` (8766) and `PI_VOICE_RELAY_HOST` (0.0.0.0).

- **Windows**: `powershell -ExecutionPolicy Bypass -File relay/install-autostart.ps1`.
  - It creates a random `PI_VOICE_TOKEN` user variable, unless one exists.
  - It registers a logon task that runs the relay hidden and restarts it after a crash, then
    checks that the relay answers. The log is `%LOCALAPPDATA%\pi-voice-relay.log`.
  - `-Firewall`, run from an elevated shell, opens the port. `-Remove` undoes the setup.
- **Linux**: run the systemd user unit `relay/pi-voice-relay.service`. Install steps are at
  the top of that file.
- **Any OS**: `PI_VOICE_TOKEN=... PI_TTS_URL=... node relay/relay.ts`.

Then give the token to the remote machines: `relay/setup-remote.sh host1 host2`. It writes the
token to `~/.profile` on Linux and macOS, and to a user variable on Windows. The token is sent
on stdin, never on a command line. Install the package on each remote machine with
`pi install`.

### Relay API

| | |
|---|---|
| `GET /health` | `ok`; checks the token |
| `GET /voices` | the TTS server's voices |
| `POST /speak` | `{"text", "voice"?, "instructions"?}`. The response starts when the audio starts and ends when playback ends. Disconnecting stops the line |
| `POST /record` | one request is one recording. Keep the chunked request body open. Raw 16 kHz PCM streams back from when the microphone is live. Ending the body stops the recording, and closing the connection cancels it. At most 5 min, one recording at a time |

### Security

Every request needs `Authorization: Bearer $PI_VOICE_TOKEN`. Anyone with the token can make
the relay computer speak and can record its microphone. Each recording is limited to 5 min and
is marked by a chime. The relay speaks plain HTTP, so the token, the text and the audio cross
the LAN in the clear. Use it on networks you trust, or put a TLS proxy in front of it.

## Self-hosted TTS

[`tts-server/`](tts-server/) runs Qwen3-TTS (1.7B, nine voices, many languages) behind an
OpenAI-compatible, streaming `/v1/audio/speech`. It runs in Docker on an NVIDIA GPU with ~6 GB
free, streams as it generates, and loads the model on the first request and
unloads it when idle, so it can share a GPU with other work. See its README.

## Develop

```bash
npm install
npm run check   # tsc
npm test        # node --test; no microphone, speakers or network needed
```

### Compare two Gemini transcription models

For each short speech clip, put the exact expected transcript in a UTF-8 file next to it
(e.g. `zh.wav.txt`). Keep both outside the repository. The following command **uploads each
clip ten times to each named provider/model** and may incur charges. Use only recordings you
have permission to send.

```bash
node scripts/compare-stt.ts --send provider/modelA provider/modelB /path/to/zh.wav /path/to/en.wav
```

It uses dictate's Gemini request with `thinkingLevel: low` and no fallback. Each JSON line
reports blocks, exact matches, request times in ms and thinking tokens (`null` when not
reported), without printing the transcripts. It does not change the configured model.

## License

MIT
