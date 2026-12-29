#!/usr/bin/env python3
"""Deepfall embedded voice service: Qwen3 TTS + Qwen3 ASR in one process, one port.

Replaces the two standalone services (TTS openai_server.py on 7871 and the
Qwen3ASR Gradio demo on 7867). The host (src/services.ts) spawns this with
pythonw and no console window; lifecycle, health polling and restarts are
owned by the host.

Routes:
  GET  /health                     -> {"status","tts","asr","tts_model","asr_model"}
  POST /v1/audio/speech            -> OpenAI-compatible TTS (wav/pcm/mp3, streaming)
  POST /v1/audio/transcriptions    -> multipart file + language; returns
                                      {"text","audio_seconds","inference_seconds"}

Run manually:
  python server.py --port 7871 --tts-model <path> --voices <json> \
      --asr-model <path> --aligner-model <path>
"""
import argparse
import asyncio
import io
import json
import logging
import os
import queue
import struct
import sys
import tempfile
import threading
import time
from typing import AsyncGenerator, Optional

import numpy as np
import torch
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel

# 语音运行时根目录：安装包把 WPy python、模型、personas 放在 <应用目录>\runtime-voice，
# Host.cs 用 DEEPFALL_VOICE_ROOT 指过来；没设就回落到开发机的 local-voice 目录。
ROOT = os.environ.get("DEEPFALL_VOICE_ROOT", "").strip() or os.path.join(
    os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "Deepfall", "voice-runtime")
_HERE = os.path.dirname(os.path.abspath(__file__))
# 推理代码、personas、VC 运行库都随插件包走；ROOT 只放下载来的 python 和模型。
TTS_SRC = os.path.join(_HERE, "faster-qwen3-tts-main")
if TTS_SRC not in sys.path:
    sys.path.insert(0, TTS_SRC)
# qwen_tts (the TTS runtime) lives in the bundled WPy distribution's site-packages.
TTS_PY_SITE = os.path.join(ROOT, "python", "Lib", "site-packages")
if os.path.isdir(TTS_PY_SITE) and TTS_PY_SITE not in sys.path:
    sys.path.insert(0, TTS_PY_SITE)
_VC = os.path.join(_HERE, "VC运行库")
if os.path.isdir(_VC):
    os.add_dll_directory(_VC)
# qwen_tts 的 speech_vq `import sox` 会在运行时 shell 出 sox.exe；随插件带的 sox.exe
# 放在 _HERE，把它和 VC 运行库一起塞进 PATH，免装系统级 sox。
_PATH_EXTRA = [p for p in (_HERE, _VC) if os.path.isdir(p)]
if _PATH_EXTRA:
    os.environ["PATH"] = os.pathsep.join(_PATH_EXTRA + [os.environ.get("PATH", "")])

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("deepfall-voice")

app = FastAPI(title="Deepfall voice service")

tts_model = None
asr_model = None
voices: dict = {}
default_voice: Optional[str] = None
SAMPLE_RATE = 24000
_model_lock = threading.Lock()  # one inference at a time across both models


class SpeechRequest(BaseModel):
    model: str = "tts-1"
    input: str
    voice: str = "alloy"
    response_format: str = "wav"
    speed: float = 1.0


def _to_pcm16(pcm: np.ndarray) -> bytes:
    return np.clip(pcm * 32768, -32768, 32767).astype(np.int16).tobytes()


def _wav_header(sample_rate: int, data_len: int = 0xFFFFFFFF) -> bytes:
    n_channels = 1
    bits = 16
    byte_rate = sample_rate * n_channels * bits // 8
    block_align = n_channels * bits // 8
    riff_size = 0xFFFFFFFF if data_len == 0xFFFFFFFF else 36 + data_len
    buf = io.BytesIO()
    buf.write(b"RIFF")
    buf.write(struct.pack("<I", riff_size))
    buf.write(b"WAVE")
    buf.write(b"fmt ")
    buf.write(struct.pack("<IHHIIHH", 16, 1, n_channels, sample_rate,
                          byte_rate, block_align, bits))
    buf.write(b"data")
    buf.write(struct.pack("<I", data_len))
    return buf.getvalue()


def _to_mp3_bytes(pcm: np.ndarray, sample_rate: int) -> bytes:
    try:
        from pydub import AudioSegment
    except ImportError:
        raise HTTPException(status_code=400, detail="mp3 requires pydub")
    segment = AudioSegment(_to_pcm16(pcm), frame_rate=sample_rate,
                           sample_width=2, channels=1)
    buf = io.BytesIO()
    segment.export(buf, format="mp3")
    return buf.getvalue()


def resolve_voice(voice_name: str) -> dict:
    if voice_name in voices:
        return voices[voice_name]
    if default_voice and default_voice in voices:
        return voices[default_voice]
    raise HTTPException(status_code=400,
                        detail=f"Voice {voice_name!r} not configured: {list(voices)}")


async def _stream_chunks(voice_cfg: dict, text: str) -> AsyncGenerator[bytes, None]:
    token_cap = min(1024, max(96, len(text) * 3))
    q: queue.Queue = queue.Queue()
    _DONE = object()

    def producer():
        try:
            with _model_lock:
                for chunk, _sr, _timing in tts_model.generate_voice_clone_streaming(
                    text=text,
                    language=voice_cfg.get("language", "Auto"),
                    ref_audio=voice_cfg["ref_audio"],
                    ref_text=voice_cfg.get("ref_text", ""),
                    chunk_size=voice_cfg.get("chunk_size", 12),
                    non_streaming_mode=False,
                    max_new_tokens=token_cap,
                ):
                    q.put(chunk)
        except Exception as exc:  # noqa: BLE001
            q.put(exc)
        finally:
            q.put(_DONE)

    threading.Thread(target=producer, daemon=True).start()
    loop = asyncio.get_event_loop()
    while True:
        item = await loop.run_in_executor(None, q.get)
        if item is _DONE:
            break
        if isinstance(item, Exception):
            raise item
        yield _to_pcm16(item)

@app.get("/health")
async def health():
    return {"status": "ok", "tts": tts_model is not None,
            "asr": asr_model is not None,
            "tts_model": getattr(tts_model, "model_name", None),
            "asr_model": getattr(asr_model, "model_name", None)}


@app.post("/v1/audio/speech")
async def create_speech(req: SpeechRequest):
    if tts_model is None:
        raise HTTPException(status_code=503, detail="TTS model not loaded")
    if not req.input.strip():
        raise HTTPException(status_code=400, detail="'input' text is empty")
    voice_cfg = resolve_voice(req.voice)
    fmt = req.response_format.lower()
    content_types = {"wav": "audio/wav", "pcm": "audio/pcm", "mp3": "audio/mpeg"}
    if fmt not in content_types:
        raise HTTPException(status_code=400, detail=f"response_format {fmt!r} unsupported")
    if fmt == "mp3":
        loop = asyncio.get_event_loop()

        def _generate():
            with _model_lock:
                return tts_model.generate_voice_clone(
                    text=req.input,
                    language=voice_cfg.get("language", "Auto"),
                    ref_audio=voice_cfg["ref_audio"],
                    ref_text=voice_cfg.get("ref_text", ""),
                    max_new_tokens=min(1024, max(96, len(req.input) * 3)),
                )

        audio_arrays, sr = await loop.run_in_executor(None, _generate)
        audio = audio_arrays[0] if audio_arrays else np.zeros(1, dtype=np.float32)
        return Response(content=_to_mp3_bytes(audio, sr), media_type=content_types[fmt])

    async def audio_stream():
        if fmt == "wav":
            yield _wav_header(SAMPLE_RATE)
        async for raw_chunk in _stream_chunks(voice_cfg, req.input):
            yield raw_chunk

    return StreamingResponse(audio_stream(), media_type=content_types[fmt])


def _normalize_wav(data: bytes) -> bytes:
    """ASR wants 16 kHz mono 16-bit; uploads may be 24 kHz TTS output or carry a
    streaming placeholder frame count. Rewrap into what transcribe() accepts."""
    import io
    import wave
    try:
        w = wave.open(io.BytesIO(data))
        nch, sw, fr = w.getnchannels(), w.getsampwidth(), w.getframerate()
        nf = w.getnframes()
        raw = w.readframes(nf if nf and nf != 0x7FFFFFFF else -1)
        w.close()
    except Exception:
        return data
    if sw != 2 or not raw:
        return data
    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32)
    if nch > 1:
        arr = arr.reshape(-1, nch).mean(axis=1)
    if fr != 16000 and len(arr):
        idx = np.linspace(0, len(arr) - 1, int(len(arr) * 16000 / fr))
        arr = np.interp(idx, np.arange(len(arr)), arr)
    out = io.BytesIO()
    w2 = wave.open(out, "wb")
    w2.setnchannels(1)
    w2.setsampwidth(2)
    w2.setframerate(16000)
    w2.writeframes(arr.astype(np.int16).tobytes())
    w2.close()
    return out.getvalue()


_LANG_MAP = {
    "zh": "Chinese", "cn": "Chinese", "chinese": "Chinese",
    "en": "English", "english": "English",
    "yue": "Cantonese", "cantonese": "Cantonese",
    "ja": "Japanese", "jp": "Japanese", "japanese": "Japanese",
    "ko": "Korean", "korean": "Korean",
    "ru": "Russian", "fr": "French", "de": "German", "es": "Spanish",
    "pt": "Portuguese", "it": "Italian", "th": "Thai", "vi": "Vietnamese",
    "ar": "Arabic", "hi": "Hindi", "id": "Indonesian", "ms": "Malay",
    "tr": "Turkish", "nl": "Dutch", "sv": "Swedish", "da": "Danish",
    "fi": "Finnish", "pl": "Polish", "cs": "Czech", "fil": "Filipino",
    "fa": "Persian", "el": "Greek", "ro": "Romanian", "hu": "Hungarian",
    "mk": "Macedonian",
}


def _norm_language(language: str) -> Optional[str]:
    """DSH hands us BCP-47-ish codes; qwen_asr wants full English names."""
    if language == "auto":
        return None
    return _LANG_MAP.get(language.strip().lower(), language)


@app.post("/v1/audio/transcriptions")
async def create_transcription(file: UploadFile = File(...),
                               language: str = Form("auto")):
    import traceback
    try:
        if asr_model is None:
            raise HTTPException(status_code=503, detail="ASR model not loaded")
        data = await file.read()
        if not data:
            raise HTTPException(status_code=400, detail="empty audio")
        data = _normalize_wav(data)
        tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
        try:
            tmp.write(data)
            tmp.close()
            started = time.time()
            loop = asyncio.get_event_loop()

            def _run():
                with _model_lock:
                    return asr_model.transcribe(tmp.name, language=_norm_language(language))

            results = await loop.run_in_executor(None, _run)
            elapsed = time.time() - started
            text = "".join(getattr(r, "text", "") or "" for r in results).strip()
            return {"text": text, "audio_seconds": 0.0, "inference_seconds": round(elapsed, 3)}
        finally:
            os.unlink(tmp.name)
    except Exception:
        with open(os.path.join(tempfile.gettempdir(), "deepfall-asr-error.log"), "a", encoding="utf-8") as fh:
            fh.write(traceback.format_exc() + "\n")
        raise


def _parse_args():
    p = argparse.ArgumentParser(description="Deepfall embedded voice service")
    p.add_argument("--port", type=int, default=7871)
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--tts-model", default=os.environ.get(
        "DEEPFALL_TTS_MODEL", os.path.join(ROOT, "models", "Qwen3-TTS-12Hz-1.7B-Base")))
    p.add_argument("--voices", default=os.environ.get(
        "DEEPFALL_TTS_VOICES", os.path.join(_HERE, "voices.json")))
    p.add_argument("--asr-model", default=os.environ.get(
        "DEEPFALL_ASR_MODEL", os.path.join(ROOT, "models", "Qwen3-ASR-0.6B")))
    p.add_argument("--aligner-model", default=os.environ.get(
        "DEEPFALL_ASR_ALIGNER", os.path.join(ROOT, "models", "Qwen3-ForcedAligner-0.6B")))
    p.add_argument("--device", default="cuda")
    p.add_argument("--no-asr", action="store_true", help="skip ASR model load")
    p.add_argument("--no-tts", action="store_true", help="skip TTS model load")
    return p.parse_args()


def main():
    global tts_model, asr_model, voices, default_voice, SAMPLE_RATE
    args = _parse_args()
    if args.device == "cuda" and not torch.cuda.is_available():
        args.device = "cpu"
        logger.info("CUDA 不可用，回落 cpu")

    if not args.no_tts:
        with open(args.voices, encoding="utf-8-sig") as f:
            voices = json.load(f)
        for v in voices.values():
            ref = v.get("ref_audio", "")
            if ref and not os.path.isabs(ref):
                v["ref_audio"] = os.path.join(os.path.dirname(os.path.abspath(args.voices)), ref)
        default_voice = next(iter(voices))
        from faster_qwen3_tts import FasterQwen3TTS
        logger.info("loading TTS %s on %s", args.tts_model, args.device)
        tts_model = FasterQwen3TTS.from_pretrained(args.tts_model, device=args.device,
                                                   dtype=torch.bfloat16)
        SAMPLE_RATE = tts_model.sample_rate
        logger.info("TTS ready, %d Hz, %d voices", SAMPLE_RATE, len(voices))

    if not args.no_asr:
        from qwen_asr import Qwen3ASRModel
        logger.info("loading ASR %s", args.asr_model)
        asr_model = Qwen3ASRModel.from_pretrained(
            args.asr_model,
            forced_aligner=args.aligner_model if os.path.isdir(args.aligner_model) else None,
        )
        logger.info("ASR ready")

    if tts_model is not None and voices:
        # First streaming request after load can race CUDA-graph warmup and come
        # back truncated; burn one short synthesis so the first real one is whole.
        v = next(iter(voices.values()))
        try:
            with _model_lock:
                for _ in tts_model.generate_voice_clone_streaming(
                        text="预热。", language=v.get("language", "Auto"),
                        ref_audio=v["ref_audio"], ref_text=v.get("ref_text", ""),
                        chunk_size=v.get("chunk_size", 12),
                        non_streaming_mode=False, max_new_tokens=96):
                    pass
        except Exception:  # noqa: BLE001
            logger.warning("warmup synthesis failed", exc_info=True)

    logger.info("listening on http://%s:%d", args.host, args.port)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
