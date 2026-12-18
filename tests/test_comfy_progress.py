from __future__ import annotations

import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from content_engine.comfy import ComfyUIClient, ComfyUIError


PROJECT = Path(__file__).resolve().parent.parent


class FakeProgressSocket:
    event: dict | None = None
    fail_connection = False
    instances = []

    def __init__(self, _base_url, _prompt_id, on_event):
        self.on_event = on_event
        self.connected = False
        self.sent = False
        type(self).instances.append(self)

    def connect(self):
        if type(self).fail_connection:
            raise ConnectionError("Events unavailable in fallback test.")
        self.connected = True

    def poll(self):
        if self.connected and not self.sent and type(self).event is not None:
            self.sent = True
            self.on_event(type(self).event)

    def close(self):
        self.connected = False


class ComfyProgressTests(unittest.TestCase):
    def setUp(self):
        FakeProgressSocket.event = None
        FakeProgressSocket.fail_connection = False
        FakeProgressSocket.instances = []
        self.temporary = tempfile.TemporaryDirectory(dir=PROJECT / "diagnostics")
        self.root = Path(self.temporary.name)
        self.environment = {
            "CONTENT_ENGINE_COMFY_BASE_URL": "http://127.0.0.1:8188",
            "CONTENT_ENGINE_COMFY_POLL_INTERVAL": "0.001",
            "CONTENT_ENGINE_COMFY_TIMEOUT": "5",
            "CONTENT_ENGINE_COMFY_STALL_TIMEOUT": "1800",
        }

    def tearDown(self):
        self.temporary.cleanup()

    def completed(self, prompt_id="prompt-1"):
        return {prompt_id: {
            "status": {"status_str": "success", "completed": True, "messages": []},
            "outputs": {"14": {"videos": [{"filename": "shot.mp4", "subfolder": "", "type": "output"}]}},
        }}

    def test_sampler_event_reports_real_step_percentage_not_fixed_progress(self):
        FakeProgressSocket.event = {"type": "progress", "data": {"prompt_id": "prompt-1", "node": "11", "value": 3, "max": 8}}
        updates = []
        with patch.dict(os.environ, self.environment), patch("content_engine.comfy_ws.ComfyUIWebSocket", FakeProgressSocket):
            client = ComfyUIClient()
            with patch.object(client, "_request", side_effect=[{"prompt_id": "prompt-1"}, {}, self.completed()]):
                item = client._run({}, {}, 5, lambda state, percent: updates.append((state, percent)), None)
        self.assertEqual("shot.mp4", item["filename"])
        sampling = next(update for update in updates if update[0].startswith("SAMPLING"))
        self.assertEqual(38, sampling[1])
        self.assertIn("sampling step 3/8", sampling[0])
        self.assertIn("elapsed", sampling[0])
        self.assertNotIn("RUNNING · 0m 00s elapsed · 35", str(updates))

    def test_history_fallback_reports_elapsed_time_without_invented_percentage(self):
        FakeProgressSocket.fail_connection = True
        updates = []
        with patch.dict(os.environ, self.environment), patch("content_engine.comfy_ws.ComfyUIWebSocket", FakeProgressSocket):
            client = ComfyUIClient()
            with patch.object(client, "_request", side_effect=[{"prompt_id": "prompt-1"}, {}, self.completed()]):
                client._run({}, {}, 5, lambda state, percent: updates.append((state, percent)), None)
        running = next(update for update in updates if update[0].startswith("RUNNING"))
        self.assertIsNone(running[1])
        self.assertIn("live sampler events unavailable", running[0])
        self.assertIn("renderer responsive", running[0])

    def test_execution_event_stall_preserves_checkpoint_for_resume(self):
        FakeProgressSocket.event = {"type": "progress", "data": {"prompt_id": "prompt-1", "node": "11", "value": 2, "max": 8}}
        environment = {**self.environment, "CONTENT_ENGINE_COMFY_STALL_TIMEOUT": "0.05"}
        checkpoint = self.root / "shot.task.json"
        with patch.dict(os.environ, environment), patch("content_engine.comfy_ws.ComfyUIWebSocket", FakeProgressSocket):
            client = ComfyUIClient()
            with patch.object(client, "_request", side_effect=lambda _method, endpoint, _payload=None: {"prompt_id": "prompt-1"} if endpoint == "/prompt" else {}):
                started = time.monotonic()
                with self.assertRaisesRegex(ComfyUIError, "execution stalled"):
                    client._run({}, {}, 5, None, checkpoint)
                self.assertLess(time.monotonic() - started, 2)
        self.assertEqual("prompt-1", json.loads(checkpoint.read_text(encoding="utf-8"))["promptId"])

    def test_other_prompt_events_do_not_reset_stall_heartbeat(self):
        FakeProgressSocket.event = {"type": "progress", "data": {"prompt_id": "another-job", "value": 8, "max": 8}}
        environment = {**self.environment, "CONTENT_ENGINE_COMFY_STALL_TIMEOUT": "0.05"}
        updates = []
        with patch.dict(os.environ, environment), patch("content_engine.comfy_ws.ComfyUIWebSocket", FakeProgressSocket):
            client = ComfyUIClient()
            with patch.object(client, "_request", side_effect=[{"prompt_id": "prompt-1"}, self.completed()]):
                client._run({}, {}, 5, lambda state, percent: updates.append((state, percent)), None)
        self.assertFalse(any(update[0].startswith("SAMPLING") for update in updates))


if __name__ == "__main__":
    unittest.main()
