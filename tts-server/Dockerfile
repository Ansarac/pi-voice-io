FROM python:3.11-slim

# Extra CA certificates (a TLS-inspecting proxy's, say): any *.crt in certs/.
COPY certs/ /usr/local/share/ca-certificates/extra/
# ffmpeg: mp3/opus/flac encoding; sox: silences the qwen-tts import warning.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg sox \
    && update-ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    UV_NATIVE_TLS=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy

COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /usr/local/bin/uv

WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-install-project --python /usr/local/bin/python3.11 \
    && rm -rf /root/.cache/uv
COPY server.py ./

ENV PATH=/app/.venv/bin:$PATH \
    HF_HOME=/hf \
    TTS_HOST=0.0.0.0 \
    TTS_PORT=8765

EXPOSE 8765
CMD ["python", "server.py"]
