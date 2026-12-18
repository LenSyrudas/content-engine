"""Local-only OpenAI-compatible narration backed by Kokoro ONNX.

This process is installed into an isolated environment by Content Engine. It
never trains or clones voices and binds to loopback unless explicitly changed.
"""
from __future__ import annotations

import argparse
import io
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import soundfile as sf
from kokoro_onnx import Kokoro


VOICE_ALIASES = {
    "marin": "af_sarah",
    "cedar": "am_michael",
    "alloy": "af_alloy",
    "ash": "am_liam",
    "ballad": "bf_emma",
    "coral": "af_bella",
    "echo": "am_echo",
    "fable": "bm_fable",
    "nova": "af_nova",
    "onyx": "am_onyx",
    "sage": "bm_george",
    "shimmer": "af_sky",
    "verse": "am_adam",
}
SUPPORTED_VOICES = set(VOICE_ALIASES.values())


class KokoroService:
    def __init__(self, model_path: Path, voices_path: Path) -> None:
        self.model = Kokoro(str(model_path), str(voices_path))
        self.lock = threading.Lock()

    def synthesize(self, payload: dict[str, Any]) -> tuple[bytes, str]:
        text = str(payload.get("input", payload.get("text", ""))).strip()
        if not text:
            raise ValueError("Narration text cannot be empty.")
        if len(text) > 100_000:
            raise ValueError("A single narration request cannot exceed 100,000 characters.")
        requested = str(payload.get("voice", "af_sarah"))
        voice = VOICE_ALIASES.get(requested, requested)
        if voice not in SUPPORTED_VOICES:
            raise ValueError(f"Unsupported Kokoro voice: {requested}")
        try:
            speed_value = payload.get("speed")
            if speed_value is None:
                length_scale = payload.get("length_scale")
                speed_value = 1.0 / float(length_scale) if length_scale not in (None, 0, 0.0) else 1.0
            speed = float(speed_value)
        except (TypeError, ValueError, ZeroDivisionError) as exc:
            raise ValueError("Speech speed must be numeric.") from exc
        if not 0.5 <= speed <= 2.0:
            raise ValueError("Speech speed must be between 0.5 and 2.0.")
        language = "en-gb" if voice.startswith("b") else "en-us"
        with self.lock:
            samples, sample_rate = self.model.create(text, voice=voice, speed=speed, lang=language)
        if not len(samples):
            raise RuntimeError("Kokoro returned an empty recording.")
        output = io.BytesIO()
        sf.write(output, samples, sample_rate, format="WAV", subtype="PCM_16")
        # Kokoro ONNX has no stochastic variation controls; report capability so clients can disclose it.
        return output.getvalue(), "unsupported"


def serve(model_path: Path, voices_path: Path, host: str, port: int) -> None:
    service = KokoroService(model_path, voices_path)

    class Handler(BaseHTTPRequestHandler):
        server_version = "ContentEngineKokoro/1.0"

        def send_json(self, status: int, value: dict[str, Any]) -> None:
            body = json.dumps(value).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802 - stdlib HTTP handler contract
            route = self.path.split("?", 1)[0]
            if route == "/health":
                self.send_json(200, {"ready": True, "provider": "kokoro-onnx", "model": "kokoro-82m"})
            elif route in {"/info", "/v1/models"}:
                self.send_json(200, {"provider": "kokoro-onnx", "model": "kokoro-82m", "voices": VOICE_ALIASES})
            else:
                self.send_json(404, {"error": "Not found."})

        def do_POST(self) -> None:  # noqa: N802 - stdlib HTTP handler contract
            route = self.path.split("?", 1)[0]
            if route not in {"/audio/speech", "/v1/audio/speech", "/synthesize"}:
                self.send_json(404, {"error": "Not found."})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length < 1 or length > 1_000_000:
                    raise ValueError("Request body must be between 1 byte and 1 MB.")
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
                if not isinstance(payload, dict):
                    raise ValueError("The request must be a JSON object.")
                audio, variation = service.synthesize(payload)
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(audio)))
                self.send_header("X-Content-Engine-Voice", VOICE_ALIASES.get(str(payload.get("voice", "")), str(payload.get("voice", "af_sarah"))))
                self.send_header("X-Content-Engine-Variation", variation)
                self.end_headers()
                self.wfile.write(audio)
            except (ValueError, json.JSONDecodeError) as exc:
                self.send_json(400, {"error": str(exc)})
            except Exception as exc:  # A synthesis failure must become a useful provider error.
                self.send_json(500, {"error": f"Kokoro synthesis failed: {exc}"})

        def log_message(self, message: str, *args: Any) -> None:
            print(f"Kokoro {self.address_string()} {message % args}", flush=True)

    server = ThreadingHTTPServer((host, port), Handler)
    print(f"Kokoro ONNX ready on http://{host}:{port} with {len(SUPPORTED_VOICES)} voices.", flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Content Engine managed Kokoro narration service")
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--voices", type=Path, required=True)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=5050)
    arguments = parser.parse_args()
    if arguments.host not in {"127.0.0.1", "localhost", "::1"}:
        parser.error("Content Engine's managed Kokoro service only permits loopback binding.")
    if not 1 <= arguments.port <= 65535:
        parser.error("Port must be between 1 and 65535.")
    serve(arguments.model, arguments.voices, arguments.host, arguments.port)


if __name__ == "__main__":
    main()
