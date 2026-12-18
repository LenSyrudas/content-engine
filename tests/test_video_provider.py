from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from content_engine.video_provider import VideoClient, VideoProviderError


class ProviderHandler(BaseHTTPRequestHandler):
    requests = []
    task_gets = []
    fail_tasks = False

    def log_message(self, *_args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        payload = json.loads(self.rfile.read(length))
        type(self).requests.append((self.path, payload, self.headers.get("X-Runway-Version")))
        self._json({"id": "task_test", "status": "PENDING"})

    def do_GET(self):
        if self.path == "/video.mp4":
            self.send_response(200)
            self.send_header("Content-Length", "4")
            self.end_headers()
            self.wfile.write(b"test")
        else:
            type(self).task_gets.append(self.path)
            if type(self).fail_tasks:
                self._json({"id": "task_test", "status": "FAILED", "failure": "Simulated terminal provider failure"})
            else:
                port = self.server.server_address[1]
                self._json({"id": "task_test", "status": "SUCCEEDED", "output": [f"http://127.0.0.1:{port}/video.mp4"]})

    def _json(self, value):
        body = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class VideoProviderTests(unittest.TestCase):
    def setUp(self):
        ProviderHandler.requests = []
        ProviderHandler.task_gets = []
        ProviderHandler.fail_tasks = False

    def test_image_to_video_contract_and_download(self):
        ProviderHandler.requests = []
        server = ThreadingHTTPServer(("127.0.0.1", 0), ProviderHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary, patch.dict(os.environ, {
                "CONTENT_ENGINE_VIDEO_API_KEY": "test-key",
                "CONTENT_ENGINE_VIDEO_BASE_URL": f"http://127.0.0.1:{server.server_address[1]}",
                "CONTENT_ENGINE_VIDEO_POLL_INTERVAL": "0",
            }):
                root = Path(temporary)
                reference = root / "reference.png"
                reference.write_bytes(b"not-a-real-image-for-contract-test")
                result = VideoClient().generate("A tracking shot", "16:9", 8, root / "shot.mp4", reference)
                self.assertEqual("task_test", result["taskId"])
                self.assertEqual(10, result["providerSeconds"])
                self.assertEqual(b"test", (root / "shot.mp4").read_bytes())
                path, payload, version = ProviderHandler.requests[0]
                self.assertEqual("/image_to_video", path)
                self.assertEqual("1280:720", payload["ratio"])
                self.assertEqual("2024-11-06", version)
                self.assertTrue(payload["promptImage"].startswith("data:image/png;base64,"))
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_checkpoint_resume_uses_existing_task(self):
        ProviderHandler.requests = []
        server = ThreadingHTTPServer(("127.0.0.1", 0), ProviderHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary, patch.dict(os.environ, {
                "CONTENT_ENGINE_VIDEO_API_KEY": "test-key",
                "CONTENT_ENGINE_VIDEO_BASE_URL": f"http://127.0.0.1:{server.server_address[1]}",
                "CONTENT_ENGINE_VIDEO_POLL_INTERVAL": "0",
            }):
                root = Path(temporary)
                checkpoint = root / "shot.task.json"
                checkpoint.write_text(json.dumps({"taskId": "task_test", "model": "gen4.5"}), encoding="utf-8")
                result = VideoClient().generate("Resume this shot", "16:9", 5, root / "shot.mp4", checkpoint=checkpoint)
                self.assertEqual("task_test", result["taskId"])
                self.assertEqual([], ProviderHandler.requests)
                self.assertEqual(["/tasks/task_test"], ProviderHandler.task_gets)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_terminal_failure_clears_checkpoint_for_explicit_retry(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), ProviderHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as temporary, patch.dict(os.environ, {
                "CONTENT_ENGINE_VIDEO_API_KEY": "test-key",
                "CONTENT_ENGINE_VIDEO_BASE_URL": f"http://127.0.0.1:{server.server_address[1]}",
                "CONTENT_ENGINE_VIDEO_POLL_INTERVAL": "0",
            }):
                root = Path(temporary)
                checkpoint = root / "shot.task.json"
                checkpoint.write_text(json.dumps({"taskId": "task_test"}), encoding="utf-8")
                ProviderHandler.fail_tasks = True
                with self.assertRaisesRegex(VideoProviderError, "Simulated terminal"):
                    VideoClient().generate("Retry this shot", "16:9", 5, root / "shot.mp4", checkpoint=checkpoint)
                self.assertFalse(checkpoint.exists())
                ProviderHandler.fail_tasks = False
                result = VideoClient().generate("Retry this shot", "16:9", 5, root / "shot.mp4", checkpoint=checkpoint)
                self.assertEqual("task_test", result["taskId"])
                self.assertEqual(1, len(ProviderHandler.requests))
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_missing_key_fails_before_request(self):
        with patch.dict(os.environ, {"CONTENT_ENGINE_VIDEO_API_KEY": "", "RUNWAYML_API_SECRET": ""}):
            with self.assertRaises(VideoProviderError):
                VideoClient().generate("A shot", "16:9", 5, Path("unused.mp4"))


if __name__ == "__main__":
    unittest.main()
