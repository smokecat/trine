"""Bounded local ASR worker for Trine speech dictation.

Framing over stdin/stdout:
  Request:  12-byte big-endian header (seq: u32, mime_code: u32, size: u32) + audio bytes
  Response: one UTF-8 JSON line per request:
            {"id": seq, "ok": true, "text": "..."}
         or {"id": seq, "ok": false, "code": "...", "message": "..."}

Decode errors are recoverable and never terminate the worker process.
"""
import io
import json
import re
import struct
import sys
from pathlib import Path

MAX_AUDIO_BYTES = 280 * 1024
MAX_DURATION_SEC = 65  # 60s budget + 5s container/encoder headroom
MAX_SAMPLES = MAX_DURATION_SEC * 16000
MAX_FRAMES = 6000

MIME_FORMATS = {
    1: "matroska",  # audio/webm
    2: "mp4",       # audio/mp4
    3: "ogg",       # audio/ogg
    4: "wav",       # audio/wav
    5: "amr",       # audio/amr-wb
}


class SpeechFail(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def probe(model_dir: Path) -> None:
    """Verify runtime imports and required model files without loading weights."""
    import av  # noqa: F401
    import numpy  # noqa: F401
    from faster_whisper.vad import get_speech_timestamps  # noqa: F401
    from opencc import OpenCC  # noqa: F401
    from sherpa_onnx import OfflineRecognizer  # noqa: F401

    if not model_dir.is_dir():
        raise FileNotFoundError("Model directory not found")
    for name in ("model.int8.onnx", "tokens.txt"):
        p = model_dir / name
        if not p.is_file() or p.stat().st_size <= 0:
            raise FileNotFoundError(f"Missing model file: {name}")


def decode_audio(data: bytes, mime_code: int):
    import av
    import numpy as np

    fmt = MIME_FORMATS.get(mime_code)
    if fmt is None:
        raise SpeechFail("unsupported", "不支持的音频格式。")

    try:
        container = av.open(io.BytesIO(data), format=fmt)
    except Exception as exc:
        raise SpeechFail("unsupported", "音频解码失败，请重试。") from exc

    resampler = av.AudioResampler(format="flt", layout="mono", rate=16000)
    chunks = []
    total_samples = 0
    frame_count = 0

    try:
        with container:
            if not container.streams.audio:
                raise SpeechFail("unsupported", "音频中缺少音轨。")
            for frame in container.decode(audio=0):
                frame_count += 1
                if frame_count > MAX_FRAMES:
                    raise SpeechFail("too_long", "录音过长，请缩短后重试。")
                for out in resampler.resample(frame):
                    arr = out.to_ndarray().reshape(-1)
                    total_samples += arr.shape[0]
                    if total_samples > MAX_SAMPLES:
                        raise SpeechFail("too_long", "录音超过 60 秒上限，请分段输入。")
                    chunks.append(arr)
            for out in resampler.resample(None):
                arr = out.to_ndarray().reshape(-1)
                total_samples += arr.shape[0]
                if total_samples > MAX_SAMPLES:
                    raise SpeechFail("too_long", "录音超过 60 秒上限，请分段输入。")
                chunks.append(arr)
    except SpeechFail:
        raise
    except Exception as exc:
        raise SpeechFail("unsupported", "音频解码失败，请重试。") from exc

    if not chunks or total_samples < 1600:  # < 100ms
        raise SpeechFail("no_speech", "未检测到有效语音。")
    return np.concatenate(chunks).astype(np.float32, copy=False)


def join_segments(parts: list[str]) -> str:
    out = ""
    for raw in parts:
        piece = raw.strip()
        if not piece:
            continue
        if not out:
            out = piece
            continue
        if re.search(r"[A-Za-z0-9]$", out) and re.match(r"^[A-Za-z0-9]", piece):
            out = f"{out} {piece}"
        else:
            out = f"{out}{piece}"
    return out


def build_recognizer(model_dir: Path):
    from faster_whisper.vad import get_speech_timestamps
    from opencc import OpenCC
    from sherpa_onnx import OfflineRecognizer

    model = OfflineRecognizer.from_sense_voice(
        model=str(model_dir / "model.int8.onnx"),
        tokens=str(model_dir / "tokens.txt"),
        language="auto",
        num_threads=2,
        use_itn=True,
    )
    simplify = OpenCC("t2s").convert

    def recognize(audio) -> str:
        timestamps = get_speech_timestamps(
            audio, min_speech_duration_ms=120, max_speech_duration_s=20
        )
        if not timestamps:
            raise SpeechFail("no_speech", "未检测到有效语音。")

        parts: list[str] = []
        for seg in timestamps:
            chunk = audio[seg["start"]:seg["end"]]
            if chunk.shape[0] < 800:
                continue
            stream = model.create_stream()
            stream.accept_waveform(16000, chunk)
            model.decode_stream(stream)
            text = simplify(stream.result.text.strip())
            if text:
                parts.append(text)

        merged = join_segments(parts).strip()
        if not merged:
            raise SpeechFail("no_speech", "未检测到有效语音。")
        return merged

    return recognize


def write_reply(sink, payload: dict) -> None:
    line = json.dumps(payload, ensure_ascii=False)
    sink.write(line.encode("utf-8") + b"\n")
    sink.flush()


def serve(source, sink, recognize) -> None:
    while header := source.read(12):
        if len(header) != 12:
            raise ValueError("Truncated header")
        seq, mime_code, size = struct.unpack(">III", header)
        if size == 0 or size > MAX_AUDIO_BYTES:
            raise ValueError("Invalid clip size")
        data = source.read(size)
        if len(data) != size:
            raise ValueError("Truncated clip")
        audio = None
        try:
            audio = decode_audio(data, mime_code)
            data = None
            text = recognize(audio)
            write_reply(sink, {"id": seq, "ok": True, "text": text})
        except SpeechFail as err:
            write_reply(sink, {"id": seq, "ok": False, "code": err.code, "message": err.message})
        except Exception:
            write_reply(sink, {"id": seq, "ok": False, "code": "unavailable", "message": "语音转写失败，请重试。"})
        finally:
            data = None
            audio = None


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--probe":
        probe(Path(sys.argv[2]))
        sys.exit(0)
    if len(sys.argv) != 2:
        sys.exit(2)
    serve(sys.stdin.buffer, sys.stdout.buffer, build_recognizer(Path(sys.argv[1])))
