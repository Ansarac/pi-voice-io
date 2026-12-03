# tts-server

Self-hosted text to speech for `speak`, on an NVIDIA GPU:
[Qwen3-TTS-12Hz-1.7B-CustomVoice](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice)
through [faster-qwen3-tts](https://github.com/andimarafioti/faster-qwen3-tts) (CUDA graphs,
streaming), behind an OpenAI-compatible `POST /v1/audio/speech`, in Docker. Nine voices,
Chinese, English, Japanese, Korean and more; the first audio arrives in about 0.2 s.

It is built for GPUs shared with other work, such as training jobs:

- nothing is on a GPU until the first request. The model then loads onto the least
  busy GPU with `TTS_MIN_FREE_VRAM_GB` free, or the request gets HTTP 503;
- one generation runs at a time, so the peak is one model (~5.4 GB in `nvidia-smi`);
- `TTS_IDLE_UNLOAD_SEC` after the last request the model unloads (`POST /unload` unloads at once).

The model runs in a child process, and unloading ends that process. A CUDA context and the
CUDA-graph memory pools stay allocated for as long as their process lives, so only ending it
brings the GPU back to 0. The server itself reads the GPUs through NVML, which creates no
CUDA context.

The configuration is the `environment:` block of `docker-compose.yml`, commented there.

## Measured (A100 40 GB)

| | GPUs idle | GPUs busy with other jobs |
|---|---|---|
| cold request (load, graph capture, warm-up generation) | ~11 s | ~14 s |
| warm, first audio | 0.17–0.23 s | 0.4–0.8 s |
| speed | 2.5× real time | 1.3–1.4× real time |
| GPU memory loaded / unloaded | ~5.4 GB / 0 | |

The official `qwen-tts` code ran at 0.66× real time without streaming. Speed follows the
GPU's other load: on a GPU at 95% it fell to 0.8×, hence the choice by load.

## API

| Method | Path | |
|---|---|---|
| POST | `/v1/audio/speech` | `{"input", "voice", "language": "Auto", "instructions", "response_format"}` |
| GET | `/v1/voices` | Serena, Vivian, Uncle_Fu, Dylan, Eric, Ryan, Aiden, Ono_Anna, Sohee (OpenAI's voice names map onto them) |
| GET | `/health` | loaded or not, device, free memory per GPU |
| POST | `/unload` | free the GPU now |

`response_format`: `pcm` streams raw 24 kHz 16-bit mono as it is generated (OpenAI's
convention); `wav`, `mp3`, `opus` and `flac` return the whole file. `instructions` (or
`instruct`) sets the style in words ("calm, a little faster"). A client that disconnects
stops the generation.

```bash
echo '{"input":"Hello from Qwen3 TTS.","response_format":"pcm"}' >body.json
curl -sN http://localhost:8765/v1/audio/speech -H 'Content-Type: application/json' --data-binary @body.json \
  | ffplay -nodisp -autoexit -f s16le -sample_rate 24000 -i -
```

## Setup

Needs Docker with the NVIDIA Container Toolkit, and a GPU with ~6 GB free. The container
never downloads: it mounts the host's Hugging Face cache read-only. Fetch the weights once
on the host (~4.3 GB):

```bash
uvx --from huggingface_hub hf download Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice
```

Then build and start:

```bash
cd tts-server
docker compose up -d --build
docker logs -f tts-server
```

`restart: unless-stopped` brings it back at boot (with `docker.service` enabled) and after
a crash, while `docker compose stop` keeps it stopped, across reboots too. After a change,
run `docker compose up -d --build` again. Logs rotate at 3 × 30 MB.

Behind a TLS-inspecting proxy, put its CA certificate (`*.crt`) into `certs/` before
building; the build passes `http_proxy`, `https_proxy` and `no_proxy` through, and `uvx`
needs `--native-tls`.

Then point pi at it: `PI_TTS_URL=http://<host>:8765/v1`.

## Versions

`uv.lock` pins the stack; the non-obvious pins are in `pyproject.toml`: torch 2.6 cu124
(runs on a CUDA 12.2 driver; transformers 5 needs torch ≥ 2.6), torchaudio matching it, and
transformers 5.15.1 (`qwen-tts-hf` breaks on later ones).
