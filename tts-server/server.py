"""OpenAI-compatible TTS server: Qwen3-TTS CustomVoice through faster-qwen3-tts.

Built for GPUs shared with training jobs:
- nothing on a GPU until the first request; the model then loads onto the least
  busy GPU with TTS_MIN_FREE_VRAM_GB free, or the request gets 503;
- one generation at a time, so the peak is one model (~5.4 GB in nvidia-smi);
- TTS_IDLE_UNLOAD_SEC after the last request the model unloads, to 0 bytes.

The model lives in a child process and unloading ends it: a CUDA context, and
CUDA-graph memory pools, stay allocated as long as their process lives. This
process never touches CUDA; it reads the GPUs through NVML, which creates no context.

faster-qwen3-tts replays the decode steps as CUDA graphs (2-4x the official
qwen-tts) and streams: response_format "pcm" returns raw 24 kHz 16-bit mono
chunk by chunk, as OpenAI's API does.
"""

from __future__ import annotations

import asyncio
import io
import logging
import multiprocessing as mp
import os
import queue
import subprocess
import threading
import time
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager
from typing import Any

import numpy as np
import pynvml
import soundfile as sf
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field

# CUDA numbers GPUs fastest-first by default, NVML by PCI bus; make them agree.
os.environ["CUDA_DEVICE_ORDER"] = "PCI_BUS_ID"

logging.basicConfig(
    level=os.getenv("TTS_LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("tts-server")

MODEL_ID = os.getenv("TTS_MODEL_ID", "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice")
DEVICE_PREF = os.getenv("TTS_DEVICE", "auto")  # auto, cuda:0, cuda:1
MIN_FREE_VRAM_GB = float(os.getenv("TTS_MIN_FREE_VRAM_GB", "6"))
IDLE_UNLOAD_SEC = float(os.getenv("TTS_IDLE_UNLOAD_SEC", "600"))
DEFAULT_VOICE = os.getenv("TTS_DEFAULT_VOICE", "Serena")
# Codec steps per streamed chunk; 12.5 steps = 1 s of audio.
CHUNK_STEPS = int(os.getenv("TTS_CHUNK_STEPS", "4"))
LOAD_TIMEOUT_SEC = 300
SAMPLE_RATE = 24_000

SPEAKERS: list[dict[str, str]] = [
    {"id": "Vivian", "native_language": "Chinese", "description": "Bright, slightly edgy young female voice."},
    {"id": "Serena", "native_language": "Chinese", "description": "Warm, gentle young female voice."},
    {"id": "Uncle_Fu", "native_language": "Chinese", "description": "Seasoned male voice with a low, mellow timbre."},
    {"id": "Dylan", "native_language": "Chinese (Beijing)", "description": "Youthful Beijing male voice with a clear, natural timbre."},
    {"id": "Eric", "native_language": "Chinese (Sichuan)", "description": "Lively Chengdu male voice with a slightly husky brightness."},
    {"id": "Ryan", "native_language": "English", "description": "Dynamic male voice with strong rhythmic drive."},
    {"id": "Aiden", "native_language": "English", "description": "Sunny American male voice with a clear midrange."},
    {"id": "Ono_Anna", "native_language": "Japanese", "description": "Playful Japanese female voice with a light, nimble timbre."},
    {"id": "Sohee", "native_language": "Korean", "description": "Warm Korean female voice with rich emotion."},
]
# OpenAI voice names, so OpenAI clients work unchanged.
VOICE_ALIASES = {
    "alloy": "Serena", "nova": "Vivian", "shimmer": "Serena", "echo": "Dylan", "fable": "Ryan",
    "onyx": "Uncle_Fu", "ash": "Aiden", "coral": "Vivian", "sage": "Serena",
}
VALID_SPEAKERS = {s["id"].lower(): s["id"] for s in SPEAKERS}


def resolve_voice(voice: str) -> str:
    key = voice.strip().lower()
    speaker = VALID_SPEAKERS.get(key) or VOICE_ALIASES.get(key)
    if not speaker:
        raise HTTPException(400, f"Unknown voice {voice!r}. Supported: {[s['id'] for s in SPEAKERS]}")
    return speaker


# ── GPUs, through NVML ──────────────────────────────────────────────────────


def gpu_readings() -> list[dict[str, float]]:
    out = []
    for i in range(pynvml.nvmlDeviceGetCount()):
        h = pynvml.nvmlDeviceGetHandleByIndex(i)
        mem = pynvml.nvmlDeviceGetMemoryInfo(h)
        out.append({
            "free_gb": mem.free / 2**30,
            "total_gb": mem.total / 2**30,
            "busy_pct": pynvml.nvmlDeviceGetUtilizationRates(h).gpu,
        })
    return out


def pick_device() -> str:
    """Of the GPUs with MIN_FREE_VRAM_GB free, the least busy: decoding is latency-bound, and
    on a GPU shared with training the compute load, not the free memory, sets the speed."""
    if DEVICE_PREF != "auto":
        return DEVICE_PREF
    gpus = gpu_readings()
    fits = [i for i, g in enumerate(gpus) if g["free_gb"] >= MIN_FREE_VRAM_GB]
    if not fits:
        best = max(g["free_gb"] for g in gpus) if gpus else 0.0
        raise HTTPException(
            503,
            f"No GPU has {MIN_FREE_VRAM_GB:.1f} GB free (best: {best:.2f} GB); "
            "not loading, to leave training jobs alone.",
        )
    busy = {i: 0 for i in fits}
    for _ in range(5):  # utilization is an instant reading: sum a few over 0.5 s
        for i in fits:
            busy[i] += pynvml.nvmlDeviceGetUtilizationRates(pynvml.nvmlDeviceGetHandleByIndex(i)).gpu
        time.sleep(0.1)
    best = min(fits, key=lambda i: (busy[i], -gpus[i]["free_gb"]))
    log.info("GPU busy %% (sum of 5): %s; free GB: %s; picked cuda:%d",
             busy, [round(g["free_gb"], 1) for g in gpus], best)
    return f"cuda:{best}"


# ── The model process ───────────────────────────────────────────────────────


def model_process(device: str, requests: mp.Queue, replies: mp.Queue, cancel: Any) -> None:
    """Loads the model, then serves requests until it gets None. Replies:
    ("ready", seconds) | ("chunk", pcm) | ("end", None) | ("error", message)."""
    # Show this process only its GPU: torch and faster-qwen3-tts touch the default device 0
    # here and there, which would put a ~400 MB context on a GPU the model does not use.
    os.environ["CUDA_DEVICE_ORDER"] = "PCI_BUS_ID"
    os.environ["CUDA_VISIBLE_DEVICES"] = device.removeprefix("cuda:")
    try:
        from faster_qwen3_tts import FasterQwen3TTS

        t0 = time.monotonic()
        model = FasterQwen3TTS.from_pretrained(MODEL_ID, device="cuda:0")
        model.warmup()  # captures the CUDA graphs
        # The first generation initializes the codec decoder (~6 s); pay it here, not on a request.
        for _ in model.generate_custom_voice_streaming(
            text="你好。", speaker=DEFAULT_VOICE, language="Auto", chunk_size=CHUNK_STEPS
        ):
            pass
        replies.put(("ready", time.monotonic() - t0))
    except BaseException as e:  # noqa: BLE001 - reported to the parent
        replies.put(("error", f"loading failed: {e!r}"))
        return

    while (req := requests.get()) is not None:
        try:
            for chunk, _sr, _timing in model.generate_custom_voice_streaming(
                text=req["text"], speaker=req["speaker"], language=req["language"],
                instruct=req["instruct"] or None, chunk_size=CHUNK_STEPS,
            ):
                if cancel.is_set():
                    break
                audio = np.asarray(chunk, dtype=np.float32).reshape(-1)
                replies.put(("chunk", (np.clip(audio, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()))
            replies.put(("end", None))
        except BaseException as e:  # noqa: BLE001 - reported to the parent
            replies.put(("error", repr(e)))


class ModelManager:
    """Owns the model process. Requests are serialized by `lock`."""

    def __init__(self) -> None:
        self.ctx = mp.get_context("spawn")
        self.lock = threading.Lock()
        self.proc: Any = None
        self.device: str | None = None
        self.requests: Any = None
        self.replies: Any = None
        self.cancel: Any = None
        self.last_used = 0.0
        self._reaper: asyncio.Task[None] | None = None

    @property
    def loaded(self) -> bool:
        return self.proc is not None and self.proc.is_alive()

    def _reply(self, timeout: float) -> tuple[str, Any]:
        """Next reply from the model process; an error if it dies or stays silent."""
        deadline = time.monotonic() + timeout
        while True:
            try:
                return self.replies.get(timeout=1.0)
            except queue.Empty:
                if not self.proc.is_alive():
                    code = self.proc.exitcode
                    self._stop_locked()
                    raise HTTPException(500, f"model process died (exit code {code})")
                if time.monotonic() > deadline:
                    self._stop_locked()
                    raise HTTPException(504, "model process timed out")

    def _ensure_loaded(self) -> None:
        if self.loaded:
            return
        self._stop_locked()
        device = pick_device()
        self.requests, self.replies, self.cancel = self.ctx.Queue(), self.ctx.Queue(), self.ctx.Event()
        self.proc = self.ctx.Process(
            target=model_process, args=(device, self.requests, self.replies, self.cancel), daemon=True
        )
        self.proc.start()
        kind, value = self._reply(LOAD_TIMEOUT_SEC)
        if kind != "ready":
            self._stop_locked()
            raise HTTPException(503, str(value))
        self.device = device
        log.info("Loaded %s on %s in %.1fs (pid %d)", MODEL_ID, device, value, self.proc.pid)

    def _stop_locked(self) -> None:
        if self.proc is None:
            return
        proc, device = self.proc, self.device
        self.proc = self.device = None
        if proc.is_alive():
            self.requests.put(None)
            proc.join(10)
        if proc.is_alive():
            proc.kill()
            proc.join(5)
        log.info("Model process on %s ended, its GPU memory freed", device)

    def unload(self) -> bool:
        with self.lock:
            loaded = self.proc is not None
            self._stop_locked()
            return loaded

    def stream(self, text: str, speaker: str, language: str, instruct: str, gone: threading.Event) -> Iterator[bytes]:
        """PCM chunks for one request; runs in a worker thread, holding the lock throughout."""
        with self.lock:
            self._ensure_loaded()
            self.cancel.clear()
            self.requests.put({"text": text, "speaker": speaker, "language": language, "instruct": instruct})
            t0, first, samples = time.monotonic(), None, 0
            try:
                while True:
                    if gone.is_set():
                        self.cancel.set()
                    kind, value = self._reply(120)
                    if kind == "end":
                        return
                    if kind == "error":
                        raise HTTPException(500, f"generation failed: {value}")
                    if not gone.is_set():
                        samples += len(value) // 2
                        if first is None:
                            first = time.monotonic() - t0
                        yield value
            finally:
                self.last_used = time.monotonic()
                total = time.monotonic() - t0
                audio = samples / SAMPLE_RATE
                log.info(
                    "%.2fs audio in %.2fs (%.2fx real time, first chunk %.0f ms), voice=%s, %d chars%s",
                    audio, total, audio / total if total else 0, (first or 0) * 1000, speaker, len(text),
                    ", client gone" if gone.is_set() else "",
                )

    def start_reaper(self) -> None:
        if IDLE_UNLOAD_SEC > 0:
            self._reaper = asyncio.create_task(self._reap())

    async def _reap(self) -> None:
        while True:
            await asyncio.sleep(min(30.0, max(1.0, IDLE_UNLOAD_SEC / 3)))
            if self.proc is None or time.monotonic() - self.last_used < IDLE_UNLOAD_SEC:
                continue
            # A busy lock means the model is in use: try again later.
            if self.lock.acquire(blocking=False):
                try:
                    if self.proc is not None and time.monotonic() - self.last_used >= IDLE_UNLOAD_SEC:
                        log.info("Idle for %.0fs", IDLE_UNLOAD_SEC)
                        await asyncio.to_thread(self._stop_locked)
                finally:
                    self.lock.release()

    def status(self) -> dict[str, Any]:
        return {
            "status": "ok",
            "model_id": MODEL_ID,
            "loaded": self.loaded,
            "device": self.device,
            "idle_seconds": round(time.monotonic() - self.last_used, 1) if self.loaded else None,
            "idle_unload_sec": IDLE_UNLOAD_SEC,
            "min_free_vram_gb": MIN_FREE_VRAM_GB,
            "default_voice": DEFAULT_VOICE,
            "gpus": [
                {"device": f"cuda:{i}", **{k: round(v, 2) for k, v in g.items()}}
                for i, g in enumerate(gpu_readings())
            ],
        }


manager = ModelManager()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    pynvml.nvmlInit()
    manager.start_reaper()
    yield
    await asyncio.to_thread(manager.unload)
    pynvml.nvmlShutdown()


app = FastAPI(title="Qwen3-TTS server", lifespan=lifespan)


class SpeechRequest(BaseModel):
    model: str = "qwen3-tts"
    input: str = Field(..., min_length=1, max_length=4096)
    voice: str = DEFAULT_VOICE
    language: str = "Auto"
    # OpenAI calls the speaking style "instructions"; "instruct" is Qwen3-TTS's name.
    instructions: str = ""
    instruct: str = ""
    response_format: str = "wav"


async def pcm_chunks(req: SpeechRequest, speaker: str) -> AsyncIterator[bytes]:
    """Bridges the generating thread to the event loop; a disconnect cancels generation."""
    loop = asyncio.get_running_loop()
    chunks: asyncio.Queue[bytes | BaseException | None] = asyncio.Queue()
    gone = threading.Event()

    def worker() -> None:
        try:
            for pcm in manager.stream(req.input.strip(), speaker, req.language or "Auto", (req.instructions or req.instruct).strip(), gone):
                loop.call_soon_threadsafe(chunks.put_nowait, pcm)
            loop.call_soon_threadsafe(chunks.put_nowait, None)
        except BaseException as e:  # noqa: BLE001 - re-raised on the event loop side
            loop.call_soon_threadsafe(chunks.put_nowait, e)

    threading.Thread(target=worker, daemon=True).start()
    try:
        while (item := await chunks.get()) is not None:
            if isinstance(item, BaseException):
                raise item
            yield item
    finally:
        gone.set()


def encode(pcm: bytes, fmt: str) -> tuple[bytes, str]:
    wav = io.BytesIO()
    sf.write(wav, np.frombuffer(pcm, dtype="<i2"), SAMPLE_RATE, format="WAV", subtype="PCM_16")
    if fmt == "wav":
        return wav.getvalue(), "audio/wav"
    out_fmt, mime, extra = {
        "mp3": ("mp3", "audio/mpeg", ["-b:a", "128k"]),
        "opus": ("ogg", "audio/ogg", ["-c:a", "libopus", "-b:a", "48k"]),
        "flac": ("flac", "audio/flac", []),
    }[fmt]
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "wav", "-i", "pipe:0", *extra, "-f", out_fmt, "pipe:1"],
        input=wav.getvalue(), capture_output=True, check=False,
    )
    if proc.returncode != 0:
        raise HTTPException(500, f"ffmpeg: {proc.stderr.decode(errors='replace')}")
    return proc.stdout, mime


@app.get("/health")
async def health() -> dict[str, Any]:
    return manager.status()


@app.get("/v1/voices")
async def voices() -> dict[str, Any]:
    return {"default_voice": DEFAULT_VOICE, "voices": SPEAKERS, "aliases": VOICE_ALIASES}


@app.post("/unload")
async def unload() -> dict[str, Any]:
    return {"unloaded": await asyncio.to_thread(manager.unload), **manager.status()}


@app.post("/v1/audio/speech")
async def speech(req: SpeechRequest) -> Response:
    speaker = resolve_voice(req.voice)
    if not req.input.strip():
        raise HTTPException(400, "input is empty")
    fmt = req.response_format.lower().strip()
    if fmt not in ("pcm", "wav", "mp3", "opus", "flac"):
        raise HTTPException(400, f"Unsupported response_format {fmt!r}: pcm, wav, mp3, opus, flac")

    chunks = pcm_chunks(req, speaker)
    # Wait for the first chunk before answering, so load and voice errors become HTTP errors.
    try:
        first = await anext(chunks)
    except StopAsyncIteration:
        first = b""
    if fmt == "pcm":
        async def body() -> AsyncIterator[bytes]:
            yield first
            async for pcm in chunks:
                yield pcm

        return StreamingResponse(body(), media_type="audio/pcm", headers={"X-Sample-Rate": str(SAMPLE_RATE)})

    pcm = first + b"".join([c async for c in chunks])
    payload, mime = await asyncio.to_thread(encode, pcm, fmt)
    return Response(payload, media_type=mime, headers={"X-Audio-Duration": f"{len(pcm) / 2 / SAMPLE_RATE:.3f}"})


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=os.getenv("TTS_HOST", "0.0.0.0"), port=int(os.getenv("TTS_PORT", "8765")))
