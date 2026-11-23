"""
Microserviço TTS Open Source para Português do Brasil (PT-BR).
Suporta Kokoro-82M (Apache 2.0, kokoro-onnx) e Piper (ONNX ultra-rápido em CPU),
expondo interface compatível com OpenAI (/v1/audio/speech) + /v1/voices + /healthz.
"""
from __future__ import annotations

import io
import os
import time
import wave
from pathlib import Path
from typing import Literal, Optional

import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

MODELS_DIR = Path(os.getenv("TTS_MODELS_DIR", "/app/models"))
DEFAULT_ENGINE = os.getenv("TTS_DEFAULT_ENGINE", "kokoro").strip().lower()
DEFAULT_VOICE = os.getenv("TTS_DEFAULT_VOICE", "pf_dora").strip()

KOKORO_MODEL_PATH = MODELS_DIR / os.getenv("KOKORO_MODEL_FILE", "kokoro-v1.0.onnx")
KOKORO_VOICES_PATH = MODELS_DIR / os.getenv("KOKORO_VOICES_FILE", "voices-v1.0.bin")

CATALOG_VOICES = [
    {"id": "pf_dora", "name": "Dora (PT-BR Feminina · Kokoro-82M)", "engine": "kokoro", "language": "pt-BR"},
    {"id": "pm_alex", "name": "Alex (PT-BR Masculina · Kokoro-82M)", "engine": "kokoro", "language": "pt-BR"},
    {"id": "pt_BR-faber-medium", "name": "Faber (PT-BR Masculina · Piper)", "engine": "piper", "language": "pt-BR"},
    {"id": "pt_BR-edresson-low", "name": "Edresson (PT-BR Ultra-Leve · Piper)", "engine": "piper", "language": "pt-BR"},
]

app = FastAPI(title="Voll Open-Source TTS Service (Kokoro-82M + Piper)", version="1.0.0")

_kokoro_instance = None
_piper_cache: dict[str, object] = {}


def _load_kokoro():
    global _kokoro_instance
    if _kokoro_instance is not None:
        return _kokoro_instance
    try:
        from kokoro_onnx import Kokoro  # type: ignore
    except Exception as exc:
        raise RuntimeError(f"kokoro-onnx não instalado: {exc}") from exc
    if not KOKORO_MODEL_PATH.exists() or not KOKORO_VOICES_PATH.exists():
        raise RuntimeError(
            f"Arquivos do Kokoro-82M ausentes em {MODELS_DIR} "
            f"(esperados: {KOKORO_MODEL_PATH.name} e {KOKORO_VOICES_PATH.name})."
        )
    _kokoro_instance = Kokoro(str(KOKORO_MODEL_PATH), str(KOKORO_VOICES_PATH))
    return _kokoro_instance


def _load_piper(voice_id: str):
    if voice_id in _piper_cache:
        return _piper_cache[voice_id]
    try:
        from piper.voice import PiperVoice  # type: ignore
    except Exception as exc:
        raise RuntimeError(f"piper-tts não instalado: {exc}") from exc
    model_path = MODELS_DIR / f"{voice_id}.onnx"
    if not model_path.exists():
        raise RuntimeError(f"Modelo Piper '{model_path.name}' não encontrado em {MODELS_DIR}.")
    voice = PiperVoice.load(str(model_path))
    _piper_cache[voice_id] = voice
    return voice


def _kokoro_available() -> bool:
    try:
        import kokoro_onnx  # noqa: F401
        return KOKORO_MODEL_PATH.exists() and KOKORO_VOICES_PATH.exists()
    except Exception:
        return False


def _piper_available() -> bool:
    try:
        import piper  # noqa: F401
        return any(MODELS_DIR.glob("pt_BR-*.onnx"))
    except Exception:
        return False


def _float_to_pcm16(samples: np.ndarray) -> bytes:
    clipped = np.clip(samples, -1.0, 1.0)
    return (clipped * 32767.0).astype(np.int16).tobytes()


def _pcm16_to_wav(pcm_bytes: bytes, sample_rate: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm_bytes)
    return buf.getvalue()


class SpeechRequest(BaseModel):
    model: str = Field(default="kokoro", description="Engine: kokoro | piper")
    voice: str = Field(default=DEFAULT_VOICE, description="ID da voz PT-BR")
    input: str = Field(..., min_length=1, max_length=2000)
    response_format: Literal["pcm", "wav"] = "pcm"
    speed: float = Field(default=1.0, ge=0.5, le=2.0)
    sample_rate: Optional[int] = Field(default=24000)


@app.get("/healthz")
def healthz():
    return {
        "ok": True,
        "engines": {
            "kokoro": _kokoro_available(),
            "piper": _piper_available(),
        },
        "defaultEngine": DEFAULT_ENGINE,
        "defaultVoice": DEFAULT_VOICE,
    }


@app.get("/v1/voices")
def list_voices():
    return {"voices": CATALOG_VOICES}


@app.post("/v1/audio/speech")
def synthesize_speech(req: SpeechRequest):
    started = time.perf_counter()
    engine = (req.model or DEFAULT_ENGINE).strip().lower()
    if engine not in ("kokoro", "piper"):
        engine = "piper" if req.voice.startswith("pt_BR-") else "kokoro"

    try:
        if engine == "kokoro":
            kokoro = _load_kokoro()
            samples, sr = kokoro.create(req.input, voice=req.voice or "pf_dora", speed=req.speed, lang="pt-br")
            pcm_bytes = _float_to_pcm16(np.asarray(samples, dtype=np.float32))
            sample_rate = int(sr)
        else:
            piper_voice = _load_piper(req.voice or "pt_BR-faber-medium")
            chunks: list[bytes] = []
            for raw_chunk in piper_voice.synthesize_stream_raw(req.input):
                chunks.append(raw_chunk)
            pcm_bytes = b"".join(chunks)
            sample_rate = int(getattr(getattr(piper_voice, "config", None), "sample_rate", 22050))
    except RuntimeError as err:
        raise HTTPException(status_code=503, detail=str(err)) from err
    except Exception as err:
        raise HTTPException(status_code=500, detail=f"Falha na síntese ({engine}): {err}") from err

    elapsed_ms = int((time.perf_counter() - started) * 1000)
    headers = {
        "X-Synthesis-Ms": str(elapsed_ms),
        "X-Sample-Rate": str(sample_rate),
        "X-TTS-Engine": engine,
    }

    if req.response_format == "wav":
        return Response(content=_pcm16_to_wav(pcm_bytes, sample_rate), media_type="audio/wav", headers=headers)
    return Response(content=pcm_bytes, media_type="audio/pcm", headers=headers)
