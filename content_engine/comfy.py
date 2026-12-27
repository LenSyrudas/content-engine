from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Callable


class ComfyUIError(RuntimeError):
    """A local ComfyUI workflow could not complete."""


def _comfy_status_error(status: dict[str, Any]) -> str:
    """Render execution_error details (type, message and the failing traceback frames).

    Raw status JSON was truncated at 1200 characters before the traceback's last frames, which
    are exactly the lines naming the failing ComfyUI file/function. Keep the useful part first.
    """
    details: list[str] = []
    for message in status.get("messages") or []:
        if not isinstance(message, (list, tuple)) or len(message) < 2:
            continue
        kind, data = message[0], message[1]
        if kind != "execution_error" or not isinstance(data, dict):
            continue
        exception_type = str(data.get("exception_type") or "Error")
        exception_message = str(data.get("exception_message") or "").strip()
        node = str(data.get("node_type") or data.get("node_id") or "")
        traceback_text = "".join(str(line) for line in (data.get("traceback") or []))
        header = f"{exception_type} in {node}: {exception_message}" if node else f"{exception_type}: {exception_message}"
        details.append(f"{header}\n{traceback_text[-1800:]}".rstrip())
    if details:
        return "\n".join(details)
    return json.dumps(status.get("messages", status))[:1200]


class ComfyUIClient:
    """Generate picture content through a local ComfyUI API and reusable workflows."""

    def __init__(self) -> None:
        self.base_url = os.environ.get("CONTENT_ENGINE_COMFY_BASE_URL", "").rstrip("/")
        self.checkpoint = os.environ.get("CONTENT_ENGINE_COMFY_CHECKPOINT", "")
        self.timeout = int(os.environ.get("CONTENT_ENGINE_COMFY_TIMEOUT", "7200"))
        self.poll_interval = float(os.environ.get("CONTENT_ENGINE_COMFY_POLL_INTERVAL", "2"))

    @property
    def enabled(self) -> bool:
        return bool(self.base_url)

    @property
    def video_enabled(self) -> bool:
        return self.enabled and bool(os.environ.get("CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW"))

    @staticmethod
    def dimensions(aspect_ratio: str) -> tuple[int, int]:
        # Keyframe sizes match the output aspect exactly (multiples of 8 for the VAE grid) so
        # mastering scales without cropping the composition the prompt asked for.
        if os.environ.get("CONTENT_ENGINE_COMPACT_IMAGES") == "1":
            return {"9:16": (432, 768), "4:5": (512, 640), "1:1": (576, 576),
                    "16:9": (640, 360), "2.39:1": (512, 216)}.get(aspect_ratio, (640, 360))
        return {"9:16": (576, 1024), "4:5": (640, 800), "1:1": (1024, 1024),
                "2.39:1": (832, 352)}.get(aspect_ratio, (1024, 576))

    @staticmethod
    def video_dimensions(aspect_ratio: str, quality: str) -> tuple[int, int]:
        """LTX generation sizes on the model's 32-px latent grid, matching the output aspect exactly
        (2.39:1 is the closest lattice point at 2.4:1). Mastering keeps the requested output size."""
        if quality == "draft":
            return {"9:16": (288, 512), "4:5": (256, 320), "1:1": (384, 384),
                    "2.39:1": (384, 160)}.get(aspect_ratio, (512, 288))
        return {"9:16": (576, 1024), "4:5": (640, 800), "1:1": (640, 640),
                "2.39:1": (768, 320)}.get(aspect_ratio, (1024, 576))

    def _image_workflow(self, checkpoint: str) -> dict[str, Any]:
        is_lcm = "lcm" in checkpoint.lower()
        sampler = {"steps": 6, "cfg": 1.5, "sampler_name": "lcm", "scheduler": "sgm_uniform"} if is_lcm else {"steps": 30, "cfg": 7, "sampler_name": "dpmpp_2m", "scheduler": "karras"}
        return {
            "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": checkpoint}},
            "2": {"class_type": "CLIPTextEncode", "inputs": {"text": "{{prompt}}", "clip": ["1", 1]}},
            "4": {"class_type": "CLIPTextEncode", "inputs": {"text": "{{negative_prompt}}", "clip": ["1", 1]}},
            "5": {"class_type": "EmptyLatentImage", "inputs": {"width": "{{width}}", "height": "{{height}}", "batch_size": 1}},
            "3": {"class_type": "KSampler", "inputs": {"seed": "{{seed}}", **sampler, "denoise": 1, "model": ["1", 0], "positive": ["2", 0], "negative": ["4", 0], "latent_image": ["5", 0]}},
            "6": {"class_type": "VAEDecode", "inputs": {"samples": ["3", 0], "vae": ["1", 2]}},
            "7": {"class_type": "SaveImage", "inputs": {"filename_prefix": "ContentEngine", "images": ["6", 0]}},
        }

    def _image_workflow_img2img(self, checkpoint: str) -> dict[str, Any]:
        """Text-guided refinement of the previous shot's keyframe: the single most effective
        local trick for keeping a subject, wardrobe and location stable across a whole film."""
        is_lcm = "lcm" in checkpoint.lower()
        sampler = {"steps": 6, "cfg": 1.5, "sampler_name": "lcm", "scheduler": "sgm_uniform"} if is_lcm else {"steps": 30, "cfg": 7, "sampler_name": "dpmpp_2m", "scheduler": "karras"}
        return {
            "1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": checkpoint}},
            "2": {"class_type": "CLIPTextEncode", "inputs": {"text": "{{prompt}}", "clip": ["1", 1]}},
            "4": {"class_type": "CLIPTextEncode", "inputs": {"text": "{{negative_prompt}}", "clip": ["1", 1]}},
            "8": {"class_type": "LoadImage", "inputs": {"image": "{{init_image}}"}},
            "9": {"class_type": "VAEEncode", "inputs": {"pixels": ["8", 0], "vae": ["1", 2]}},
            "3": {"class_type": "KSampler", "inputs": {"seed": "{{seed}}", **sampler, "denoise": "{{denoise}}", "model": ["1", 0], "positive": ["2", 0], "negative": ["4", 0], "latent_image": ["9", 0]}},
            "6": {"class_type": "VAEDecode", "inputs": {"samples": ["3", 0], "vae": ["1", 2]}},
            "7": {"class_type": "SaveImage", "inputs": {"filename_prefix": "ContentEngine", "images": ["6", 0]}},
        }

    @staticmethod
    def _workflow(path_value: str | None) -> dict[str, Any] | None:
        if not path_value:
            return None
        path = Path(path_value)
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not data:
            raise ComfyUIError("The ComfyUI API workflow must be a non-empty JSON object.")
        return data

    @staticmethod
    def _ltx_reference_workflow(
        workflow: dict[str, Any], multi_reference: bool = False, midpoint_reference: bool = False,
    ) -> dict[str, Any] | None:
        """Connect native LTX image conditioning to the packaged text-to-video graph."""
        def nodes_of_type(class_type: str) -> list[str]:
            return [node_id for node_id, node in workflow.items() if node.get("class_type") == class_type]

        required = {class_type: nodes_of_type(class_type) for class_type in (
            "CheckpointLoaderSimple", "EmptyLTXVLatentVideo", "LTXVConditioning",
        )}
        if any(len(node_ids) != 1 for node_ids in required.values()):
            return None
        sampler_ids = nodes_of_type("SamplerCustom") + nodes_of_type("SamplerCustomAdvanced")
        if len(sampler_ids) != 1:
            return None
        guided = json.loads(json.dumps(workflow))
        checkpoint_id = required["CheckpointLoaderSimple"][0]
        conditioning_id = required["LTXVConditioning"][0]
        sampler_id = sampler_ids[0]
        sample_outputs = [node["inputs"]["samples"] for node in workflow.values() if node["inputs"].get("samples", [None])[0] == sampler_id]
        if len(sample_outputs) != 1:
            return None
        image_id = "content_engine_reference_image"
        anchor_image_id = "content_engine_subject_anchor_image"
        guide_id = "content_engine_ltx_reference"
        guided[image_id] = {"class_type": "LoadImage", "inputs": {"image": "{{reference_image}}"}}
        guide_inputs = {
            "positive": [conditioning_id, 0], "negative": [conditioning_id, 1],
            "vae": [checkpoint_id, 2], "image": [image_id, 0],
            "width": "{{width}}", "height": "{{height}}", "length": "{{frames}}",
            "batch_size": 1, "strength": "{{reference_strength}}",
        }
        if multi_reference:
            guided[anchor_image_id] = {"class_type": "LoadImage", "inputs": {"image": "{{subject_anchor_image}}"}}
            guide_inputs.update({
                "subject_anchor": [anchor_image_id, 0],
                "subject_anchor_strength": "{{subject_anchor_strength}}",
                # The structure-guide node requires these inputs even without a
                # midpoint image. Zero strength keeps start/end-only shots neutral.
                "midpoint_strength": 0.0,
                "midpoint_frame": "{{midpoint_frame}}",
            })
        if midpoint_reference:
            if not multi_reference:
                return None
            midpoint_image_id = "content_engine_midpoint_image"
            guided[midpoint_image_id] = {"class_type": "LoadImage", "inputs": {"image": "{{midpoint_image}}"}}
            guide_inputs.update({
                "midpoint": [midpoint_image_id, 0],
                "midpoint_strength": "{{midpoint_strength}}",
                "midpoint_frame": "{{midpoint_frame}}",
            })
        guided[guide_id] = {
            "class_type": "ContentEngineLTXVStructureGuideCPU" if multi_reference else "ContentEngineLTXVImgToVideoCPU",
            "inputs": guide_inputs,
        }
        for scheduler_id in nodes_of_type("LTXVScheduler"):
            guided[scheduler_id]["inputs"]["latent"] = [guide_id, 2]
        if "SamplerCustomAdvanced" == guided[sampler_id]["class_type"]:
            guider_ids = nodes_of_type("ContentEngineLTXDistilledGuider")
            if len(guider_ids) != 1:
                return None
            guided[guider_ids[0]]["inputs"].update({"positive": [guide_id, 0], "negative": [guide_id, 1]})
        else:
            guided[sampler_id]["inputs"].update({"positive": [guide_id, 0], "negative": [guide_id, 1]})
        guided[sampler_id]["inputs"]["latent_image"] = [guide_id, 2]
        if multi_reference:
            # Native keyframe guides append a conditioning latent. Crop it after
            # sampling so decoding retains exactly the requested 8*n+1 frames.
            crop_id = "content_engine_ltx_crop_guides"
            guided[crop_id] = {
                "class_type": "LTXVCropGuides",
                "inputs": {"positive": [guide_id, 0], "negative": [guide_id, 1], "latent": [sampler_id, sample_outputs[0][1]]},
            }
            for node in guided.values():
                if node["inputs"].get("samples") == sample_outputs[0]:
                    node["inputs"]["samples"] = [crop_id, 2]
        return guided

    @staticmethod
    def _substitute(value: Any, replacements: dict[str, Any]) -> Any:
        if isinstance(value, dict):
            return {key: ComfyUIClient._substitute(item, replacements) for key, item in value.items()}
        if isinstance(value, list):
            return [ComfyUIClient._substitute(item, replacements) for item in value]
        if isinstance(value, str):
            for key, replacement in replacements.items():
                token = "{{" + key + "}}"
                if value == token:
                    return replacement
                value = value.replace(token, str(replacement))
        return value

    def _request(self, method: str, endpoint: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        attempts = 1 if method == "POST" else 4
        for attempt in range(attempts):
            request = urllib.request.Request(
                f"{self.base_url}{endpoint}", data=body, method=method,
                headers={"Content-Type": "application/json"},
            )
            try:
                with urllib.request.urlopen(request, timeout=120) as response:
                    return json.loads(response.read().decode("utf-8"))
            except urllib.error.HTTPError as exc:
                detail = exc.read().decode("utf-8", errors="replace")[:1200]
                raise ComfyUIError(f"ComfyUI HTTP {exc.code}: {detail}") from exc
            except (urllib.error.URLError, TimeoutError) as exc:
                if attempt == attempts - 1:
                    raise ComfyUIError(f"ComfyUI is not reachable at {self.base_url}: {exc}") from exc
                time.sleep(2 ** attempt)
        raise ComfyUIError("ComfyUI request failed.")

    def _upload_reference(self, reference: Path) -> str:
        boundary = f"ContentEngine-{uuid.uuid4().hex}"
        filename = reference.name
        mime = mimetypes.guess_type(filename)[0] or "image/png"
        content = reference.read_bytes()
        body = (
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"{filename}\"\r\n"
            f"Content-Type: {mime}\r\n\r\n"
        ).encode("utf-8") + content + f"\r\n--{boundary}--\r\n".encode("utf-8")
        request = urllib.request.Request(
            f"{self.base_url}/upload/image", data=body, method="POST",
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        )
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                result = json.loads(response.read().decode("utf-8"))
        except (urllib.error.URLError, TimeoutError) as exc:
            raise ComfyUIError(f"Could not upload the reference image to ComfyUI: {exc}") from exc
        name = result.get("name")
        if not name:
            raise ComfyUIError("ComfyUI did not return the uploaded reference filename.")
        return str(name)

    def _run(
        self, workflow: dict[str, Any], replacements: dict[str, Any], timeout: int,
        progress: Callable[[str, int | None], None] | None, checkpoint: Path | None,
    ) -> dict[str, str]:
        from content_engine.comfy_ws import ComfyUIWebSocket

        rendered = self._substitute(workflow, replacements)

        def submit() -> str:
            created = self._request("POST", "/prompt", {"prompt": rendered})
            created_id = str(created.get("prompt_id") or "")
            if not created_id:
                raise ComfyUIError(f"ComfyUI did not accept the workflow: {created}")
            if checkpoint:
                temporary = checkpoint.with_name(f"{checkpoint.name}.tmp")
                temporary.write_text(json.dumps({"promptId": created_id, "provider": "ComfyUI", "directionSha256": direction_sha}), encoding="utf-8")
                temporary.replace(checkpoint)
            return created_id

        prompt_id = ""
        record = None
        direction_sha = hashlib.sha256(json.dumps(rendered, sort_keys=True).encode("utf-8")).hexdigest()
        if checkpoint and checkpoint.exists():
            try:
                saved = json.loads(checkpoint.read_text(encoding="utf-8"))
                prompt_id = str(saved["promptId"])
                if saved.get("directionSha256") not in (None, direction_sha):
                    # The plan or direction changed since this prompt was queued: replaying its
                    # output would silently mix footage from a different creative direction.
                    prompt_id = ""
                    checkpoint.unlink(missing_ok=True)
                    if progress:
                        progress("DIRECTION CHANGED · resubmitting", None)
            except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError):
                checkpoint.unlink(missing_ok=True)
                prompt_id = ""
            if prompt_id:
                history = self._request("GET", f"/history/{urllib.parse.quote(prompt_id)}")
                record = history.get(prompt_id)
                if not record:
                    queue = self._request("GET", "/queue")
                    active_ids = {
                        str(entry[1])
                        for name in ("queue_running", "queue_pending")
                        for entry in queue.get(name) or []
                        if isinstance(entry, list) and len(entry) > 1
                    }
                    if prompt_id not in active_ids:
                        checkpoint.unlink(missing_ok=True)
                        if progress:
                            progress("RECOVERING", None)
                        prompt_id = submit()
        if not prompt_id:
            prompt_id = submit()

        started = time.monotonic()
        last_http_response = started
        last_execution_event: float | None = None
        last_report = 0.0
        detail = "waiting for execution events"
        stall_timeout = max(0.05, float(os.environ.get("CONTENT_ENGINE_COMFY_STALL_TIMEOUT", "1800")))

        def elapsed(now: float) -> str:
            seconds = max(0, int(now - started))
            return f"{seconds // 60}m {seconds % 60:02d}s"

        def report(state: str, percent: int | None = None) -> None:
            if not progress:
                return
            now = time.monotonic()
            heartbeat = "renderer responsive" if now - last_http_response < 15 else "checking renderer"
            age = f" · last execution event {int(now - last_execution_event)}s ago" if last_execution_event is not None else ""
            progress(f"{state} · {elapsed(now)} elapsed · {detail} · {heartbeat}{age}", percent)

        def execution_event(message: dict[str, Any]) -> None:
            nonlocal last_execution_event, detail
            kind = str(message.get("type") or "")
            data = message.get("data") or {}
            if not isinstance(data, dict) or str(data.get("prompt_id") or prompt_id) != prompt_id:
                return
            if kind == "progress":
                value = max(0, int(data.get("value") or 0))
                total = max(0, int(data.get("max") or 0))
                detail = f"sampling step {value}/{total}" if total else "sampling"
                percent = min(100, round(value / total * 100)) if total else None
                last_execution_event = time.monotonic()
                report("SAMPLING", percent)
            elif kind in {"execution_start", "executing", "executed", "execution_success"}:
                node = data.get("node")
                detail = "finalizing output" if kind == "execution_success" or (kind == "executing" and node is None) else f"processing renderer node {node or 'setup'}"
                last_execution_event = time.monotonic()
                report("FINALIZING" if kind == "execution_success" else "RUNNING")
            elif kind == "execution_error":
                detail = "renderer reported an execution error"
                last_execution_event = time.monotonic()
                report("ERROR")

        monitor = ComfyUIWebSocket(self.base_url, prompt_id, execution_event)
        try:
            monitor.connect()
        except (ConnectionError, OSError, ValueError):
            monitor.close()
            detail = "live sampler events unavailable; using renderer history"
        try:
            while time.monotonic() - started < timeout:
                monitor.poll()
                now = time.monotonic()
                if last_execution_event is not None and now - last_execution_event >= stall_timeout:
                    raise ComfyUIError(
                        f"ComfyUI execution stalled: no sampler or node events for {int(now - last_execution_event)} seconds; "
                        f"prompt {prompt_id} may still be running. Its checkpoint was preserved for safe resume."
                    )
                if record is None:
                    history = self._request("GET", f"/history/{urllib.parse.quote(prompt_id)}")
                    last_http_response = time.monotonic()
                    record = history.get(prompt_id)
                if record:
                    status = record.get("status") or {}
                    state = str(status.get("status_str") or "completed")
                    detail = "renderer history returned"
                    report(state.upper(), 100 if status.get("completed") else None)
                    if state == "error" or status.get("status_str") == "error":
                        if checkpoint:
                            checkpoint.unlink(missing_ok=True)
                        raise ComfyUIError(f"ComfyUI workflow failed: {_comfy_status_error(status)}")
                    for node_output in (record.get("outputs") or {}).values():
                        for kind in ("videos", "gifs", "images"):
                            for item in node_output.get(kind) or []:
                                if item.get("filename"):
                                    return item
                    if checkpoint:
                        checkpoint.unlink(missing_ok=True)
                    raise ComfyUIError("ComfyUI completed without a generated image or video output.")
                if time.monotonic() - last_report >= 15 or last_report == 0:
                    report("RUNNING")
                    last_report = time.monotonic()
                time.sleep(self.poll_interval)
        finally:
            monitor.close()
        raise ComfyUIError(f"ComfyUI workflow timed out after {timeout} seconds; prompt {prompt_id} may still be running. Its checkpoint was preserved for safe resume.")

    def _download(self, item: dict[str, str], target: Path) -> None:
        query = urllib.parse.urlencode({
            "filename": item["filename"], "subfolder": item.get("subfolder", ""), "type": item.get("type", "output"),
        })
        request = urllib.request.Request(f"{self.base_url}/view?{query}")
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_name(f"{target.name}.downloading")
        temporary.unlink(missing_ok=True)
        try:
            with urllib.request.urlopen(request, timeout=180) as response, temporary.open("wb") as output:
                while chunk := response.read(1024 * 1024):
                    output.write(chunk)
                output.flush()
                os.fsync(output.fileno())
            if temporary.stat().st_size < 1:
                raise ComfyUIError("ComfyUI returned an empty output file.")
            temporary.replace(target)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            temporary.unlink(missing_ok=True)
            raise ComfyUIError(f"Could not download the ComfyUI output: {exc}") from exc

    def generate_image(self, prompt: str, aspect_ratio: str, target: Path, seed: int, init_image: Path | None = None, denoise: float = 0.68) -> Path:
        if not self.enabled:
            raise ComfyUIError("Configure ComfyUI in AI provider setup before generating local AI images.")
        workflow = self._workflow(os.environ.get("CONTENT_ENGINE_COMFY_IMAGE_WORKFLOW"))
        if workflow is not None and init_image is not None and "{{init_image}}" not in json.dumps(workflow):
            # A custom workflow cannot honor chained keyframes; fall back to a cold keyframe rather
            # than silently ignoring the consistency request.
            init_image = None
        if workflow is None:
            if not self.checkpoint:
                raise ComfyUIError("Choose an installed ComfyUI checkpoint or supply an image API workflow.")
            workflow = self._image_workflow_img2img(self.checkpoint) if init_image is not None else self._image_workflow(self.checkpoint)
        width, height = self.dimensions(aspect_ratio)
        replacements: dict[str, Any] = {
            "prompt": prompt, "negative_prompt": "text, letters, logos, watermark, low quality, distorted anatomy",
            "width": width, "height": height, "seed": seed, "filename_prefix": "ContentEngine",
        }
        if init_image is not None:
            replacements["init_image"] = self._upload_reference(init_image)
            replacements["denoise"] = round(max(0.05, min(1.0, float(denoise))), 3)
        item = self._run(workflow, replacements, self.timeout, None, None)
        self._download(item, target)
        return target

    def generate_video(
        self, prompt: str, aspect_ratio: str, duration: float, target: Path,
        reference: Path | None, progress: Callable[[str, int], None] | None,
        checkpoint: Path | None, seed: int, quality: str = "draft",
        reference_strength: float = 0.85, subject_anchor: Path | None = None,
        subject_anchor_strength: float = 0.20, video_model: str = "auto",
        dimensions: tuple[int, int] | None = None, negative_prompt: str | None = None,
        midpoint_reference: Path | None = None, midpoint_strength: float = 1.0,
        motion_context_frames: int = 0,
    ) -> dict[str, str | int | float | bool | None]:
        if not self.enabled:
            raise ComfyUIError("Configure ComfyUI in AI provider setup before generating local AI video.")
        packaged_workflows = {"ltx2b": "ltx-video-api.json", "ltx13b": "ltx-video-13b-api.json", "wan22": "wan22-ti2v-5b-api.json"}
        if video_model != "auto" and video_model not in ("ltx23", "ltx25") and video_model not in packaged_workflows:
            raise ComfyUIError("Choose automatic, LTX Video 2B, LTX Video 13B, Wan 2.2 TI2V-5B, LTX-2.3 22B, or LTX-2.5 22B.")
        if video_model in ("auto", "ltx23", "ltx25"):
            # LTX-2.3/LTX-2.5 (ComfyUI-LTXVideo node pack) ship no verifiable bundled API
            # workflow, so both render with the operator-supplied export exactly like automatic
            # selection — one shared CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW code path.
            workflow_path = os.environ.get("CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW", "")
            if not workflow_path:
                if video_model == "ltx25":
                    raise ComfyUIError(
                        "LTX-2.5 ships no bundled workflow. Load the video_ltx2_5_i2v template in ComfyUI "
                        "(ComfyUI-LTXVideo node pack), export it in API format, and set "
                        "CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW to that file before generating local AI video."
                    )
                if video_model == "ltx23":
                    raise ComfyUIError(
                        "LTX-2.3 ships no bundled workflow. Load an LTX-2.3 graph from the ComfyUI-LTXVideo "
                        "node pack (custom_nodes/ComfyUI-LTXVideo/example_workflows/2.3), export it in API "
                        "format, and set CONTENT_ENGINE_COMFY_VIDEO_WORKFLOW to that file before generating "
                        "local AI video."
                    )
                raise ComfyUIError("Save a ComfyUI video API workflow before choosing local AI video.")
        else:
            workflow_path = str(Path(__file__).resolve().parents[1] / "workflows" / packaged_workflows[video_model])
        workflow = self._workflow(workflow_path)
        assert workflow is not None
        width, height = dimensions or self.video_dimensions(aspect_ratio, quality)
        is_wan = video_model == "wan22"
        if motion_context_frames and (not is_wan or not reference or motion_context_frames not in (1, 5)):
            raise ComfyUIError("Motion continuity needs one or five previous frames and a Wan 2.2 reference.")
        stride = 4 if is_wan else 8
        required = round(duration * 24) + motion_context_frames
        frames = max(1, ((required + stride - 2) // stride) * stride + 1)
        midpoint_frame = (frames - 1) // 2
        checkpoints = [node["inputs"].get("ckpt_name", "") for node in workflow.values() if node.get("class_type") == "CheckpointLoaderSimple"]
        checkpoint_name = checkpoints[0] if len(checkpoints) == 1 else ""
        is_ltx13b = checkpoint_name == "ltxv-13b-0.9.8-distilled-fp8.safetensors"
        steps = 8 if is_ltx13b or quality == "draft" else 20
        is_ltx = any(node.get("class_type") == "EmptyLTXVLatentVideo" for node in workflow.values())
        if reference is None and subject_anchor is not None:
            reference = subject_anchor
            subject_anchor = None
        if is_wan:
            checkpoint_name = workflow["1"]["inputs"]["unet_name"]
            steps = 20 if quality == "draft" else 30
            if not dimensions:
                landscape = (832, 480) if quality == "draft" else (1280, 704)
                square = 640 if quality == "draft" else 960
                width, height = {
                    "9:16": landscape[::-1], "1:1": (square, square),
                    "4:5": (576, 704) if quality == "draft" else (864, 1088),
                    "2.39:1": (960, 416) if quality == "draft" else (1472, 608),
                }.get(aspect_ratio, landscape)
            if reference:
                workflow["12"] = {"class_type": "LoadImage", "inputs": {"image": "{{reference_image}}"}}
                workflow["6"]["inputs"]["start_image"] = ["12", 0]
                reference_strength = 1.0
        distinct_anchor = bool(
            reference and subject_anchor and subject_anchor_strength > 0
            and reference.resolve() != subject_anchor.resolve()
        )
        midpoint_guided = bool(midpoint_reference and midpoint_strength > 0)
        if midpoint_guided and not distinct_anchor:
            raise ComfyUIError("Native midpoint guidance requires distinct start and end reference images.")
        reference_guided = False
        subject_anchor_guided = False
        if reference:
            serialized = json.dumps(workflow)
            if "{{reference_image}}" not in serialized and is_ltx:
                guided = self._ltx_reference_workflow(
                    workflow, multi_reference=distinct_anchor, midpoint_reference=midpoint_guided,
                )
                if guided is None:
                    raise ComfyUIError("The selected LTX workflow could not add native reference guidance. Check its sampler and conditioning nodes.")
                workflow = guided
                serialized = json.dumps(workflow)
            reference_guided = "{{reference_image}}" in serialized
            subject_anchor_guided = distinct_anchor and "{{subject_anchor_image}}" in serialized
            midpoint_guided = midpoint_guided and "{{midpoint_image}}" in serialized
            if not reference_guided:
                raise ComfyUIError("The selected ComfyUI workflow does not accept a reference image. Choose an LTX model or a reference-enabled workflow.")
            if midpoint_reference is not None and not midpoint_guided:
                raise ComfyUIError("The selected ComfyUI workflow does not accept native midpoint guidance.")
        replacements = {
            "prompt": prompt,
            "negative_prompt": negative_prompt or "text, letters, logos, watermark, low quality, underexposed face, crushed shadows, silhouette, flicker, distorted anatomy, static image, motion artifacts, duplicated subject, double exposure, ghosting, morphing geometry, warping, melting, unstable object structure, flickering fine details",
            "width": width, "height": height, "frames": frames, "fps": 24, "steps": steps,
            "seed": seed, "duration": duration, "filename_prefix": "ContentEngineVideo",
            "reference_image": self._upload_reference(reference) if reference and reference_guided else "",
            "reference_strength": reference_strength,
            "subject_anchor_image": self._upload_reference(subject_anchor) if subject_anchor_guided else "",
            "subject_anchor_strength": subject_anchor_strength,
            "midpoint_image": self._upload_reference(midpoint_reference) if midpoint_guided else "",
            "midpoint_strength": midpoint_strength,
            "midpoint_frame": midpoint_frame,
        }
        item = self._run(workflow, replacements, self.timeout, progress, checkpoint)
        self._download(item, target)
        return {
            "taskId": item["filename"], "provider": "ComfyUI",
            "model": "Wan 2.2 TI2V-5B" if is_wan else "LTX-2.5 22B distilled (low-VRAM)" if video_model == "ltx25" else "LTX-2.3 22B distilled (bring-your-own-workflow)" if video_model == "ltx23" else "LTX Video 13B 0.9.8 distilled" if is_ltx13b else "LTX Video 2B 0.9.5" if is_ltx else "Custom API workflow",
            "providerSeconds": duration, "generationWidth": width, "generationHeight": height,
            "generationFrames": frames, "generationFps": 24, "diffusionSteps": steps,
            "motionContextFrames": motion_context_frames,
            "workflowIdentity": Path(workflow_path).name,
            "workflowSha256": hashlib.sha256(json.dumps(workflow, sort_keys=True).encode("utf-8")).hexdigest(),
            "checkpointName": checkpoint_name or None,
            "referenceGuided": reference_guided,
            "referenceStrength": reference_strength if reference_guided else None,
            "subjectAnchorGuided": subject_anchor_guided,
            "subjectAnchorStrength": subject_anchor_strength if subject_anchor_guided else None,
            "midpointGuided": midpoint_guided,
            "midpointStrength": midpoint_strength if midpoint_guided else None,
            "midpointFrame": midpoint_frame if midpoint_guided else None,
            "subjectAnchorMode": (
                "separate-midpoint-end-keyframes" if midpoint_guided
                else "separate-end-keyframe" if any(node.get("class_type") == "ContentEngineLTXVStructureGuideCPU" for node in workflow.values())
                else "custom-workflow" if subject_anchor_guided else None
            ),
        }
