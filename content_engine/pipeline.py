from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any

from .llm import LLMClient

from .agents import ExecutiveProducer, Screenwriter, Showrunner, SoundDesigner, VisualDirector
from .models import AGENTS, ProductionSpec
from .render import CinematicRenderer


class ContentEngine:
    """Runs exactly five specialist agents, then masters the approved production."""

    def __init__(self, project_root: Path) -> None:
        self.project_root = project_root

    def run(self, job_root: Path, spec: ProductionSpec, resume: bool = False) -> dict[str, Any]:
        if spec.wan_movie and resume and (job_root / "package.json").exists():
            # Keep the exact direction and seeds that produced the completed motion context.
            package = json.loads((job_root / "package.json").read_text(encoding="utf-8"))
            return self.render(job_root, spec, package, resume=True)
        planned = self.plan(job_root, spec)
        return self.render(job_root, spec, planned["package"], resume=resume)

    def plan(self, job_root: Path, spec: ProductionSpec) -> dict[str, Any]:
        started = time.monotonic()
        llm = LLMClient()
        storyteller = LLMClient(local_model=spec.wan_writer) if spec.wan_movie and spec.wan_writer else llm
        states = [{**agent, "status": "queued", "source": None, "elapsedSeconds": 0} for agent in AGENTS]

        def progress(update: dict[str, Any]) -> None:
            payload = {"updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "agents": states, **update}
            temporary = job_root / "progress.tmp"
            temporary.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            # Windows desktop polling can briefly hold the destination open.
            for attempt in range(40):
                try:
                    temporary.replace(job_root / "progress.json")
                    break
                except PermissionError:
                    if attempt == 39:
                        raise
                    time.sleep(0.05)

        def run_agent(index: int, function):
            states[index]["status"] = "running"
            progress({"stage": "agents", "percent": 5 + index * 10, "currentAgent": AGENTS[index]["id"], "message": f"{AGENTS[index]['name']} is working"})
            agent_started = time.monotonic()
            result = function()
            states[index].update(status="completed", source=result[-1], elapsedSeconds=round(time.monotonic() - agent_started, 2))
            progress({"stage": "agents", "percent": 12 + index * 10, "currentAgent": AGENTS[index]["id"], "message": f"{AGENTS[index]['name']} completed the handoff"})
            return result[0]

        autonomy = None
        if spec.autonomous:
            from .autonomous import restore_concept

            states[0]["status"] = "running"
            progress({"stage": "agents", "percent": 2, "currentAgent": "showrunner", "message": "Showrunner is developing an original concept"})
            brief_path = job_root / "autonomous-brief.json"
            if brief_path.exists():
                autonomy = restore_concept(spec, json.loads(brief_path.read_text(encoding="utf-8")))
            else:
                autonomy = Showrunner(storyteller).prepare(spec)
                temporary = job_root / "autonomous-brief.tmp"
                temporary.write_text(json.dumps(autonomy, indent=2, ensure_ascii=False), encoding="utf-8")
                temporary.replace(brief_path)
            # The generated concept is frozen before any subsequent agent or render.
            temporary = job_root / "spec.tmp"
            temporary.write_text(json.dumps(spec.as_dict(), indent=2, ensure_ascii=False), encoding="utf-8")
            temporary.replace(job_root / "spec.json")
            progress({"stage": "agents", "percent": 4, "currentAgent": "showrunner", "message": f"Original concept ready · {autonomy['source']}"})

        brief = run_agent(0, lambda: Showrunner(storyteller).run(spec))
        script = run_agent(1, lambda: Screenwriter(storyteller).run(spec, brief))
        shots = run_agent(2, lambda: VisualDirector(storyteller).run(spec, brief, script))
        sound = run_agent(3, lambda: SoundDesigner(llm).run(spec, brief, shots))
        review = run_agent(4, lambda: ExecutiveProducer(llm).run(spec, brief, script, shots, sound))
        if not review["approved"]:
            raise RuntimeError("The Executive Producer blocked an incomplete production package.")

        package = {
            "version": 1,
            "type": "content-engine-cinematic-production",
            "title": brief["title"],
            "logline": brief["logline"],
            "creativeThesis": brief["creative_thesis"],
            "formatLabel": brief["format_label"],
            "audience": brief["audience"],
            "keywords": brief["keywords"],
            "spec": spec.as_dict(),
            "script": script,
            "shots": [shot.as_dict() for shot in shots],
            "sound": sound,
            "audio": {"narrationMode": "none", "voice": "marin", "localVoice": os.environ.get("CONTENT_ENGINE_LOCAL_VOICE_NAME", "en_US-lessac-medium"), "localVoiceRate": 1.0, "localVoiceVariation": 0.35, "localVoicePitch": 1.0, "musicVolume": 0.72, "narrationVolume": 1.0, "effectsVolume": 0.65, "ducking": True, "loudness": "web"},
            "finishing": {"look": "neutral"},
            "review": review,
            "agents": states,
            "generationMode": "Local Qwen + Wan" if spec.wan_writer.startswith("qwen") else "Connected AI + local mastering" if any(agent["source"] == "Connected AI" for agent in states) else "Local intelligence + local mastering",
        }
        if autonomy:
            package["autonomy"] = autonomy
        plan_file = job_root / "package.planning.tmp"
        plan_file.write_text(json.dumps(package, indent=2, ensure_ascii=False), encoding="utf-8")
        plan_file.replace(job_root / "package.json")
        post_copy = f"{script['caption']}\n\n{script['cta']}\n\n{' '.join(script['hashtags'])}\n"
        (job_root / "post-copy.txt").write_text(post_copy, encoding="utf-8")
        screenplay = [f"{brief['title']}\n{brief['logline']}\n"]
        for shot in shots:
            screenplay.extend([f"\n{shot.number:02d} · {shot.supporting_text} · {shot.duration:g}s", shot.headline, shot.voiceover, f"CAMERA: {shot.camera}", f"VISUAL: {shot.visual_prompt}"])
        (job_root / "screenplay.txt").write_text("\n".join(screenplay), encoding="utf-8")

        return {"status": "awaiting-approval", "package": package, "elapsedSeconds": round(time.monotonic() - started, 2)}

    def render(self, job_root: Path, spec: ProductionSpec, package: dict[str, Any], shot_indexes: set[int] | None = None, resume: bool = False) -> dict[str, Any]:
        started = time.monotonic()
        states = package.get("agents", [{**agent, "status": "completed", "source": "Approved plan", "elapsedSeconds": 0} for agent in AGENTS])

        def progress(update: dict[str, Any]) -> None:
            payload = {"updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "agents": states, **update}
            temporary = job_root / "progress.tmp"
            temporary.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            for attempt in range(40):
                try:
                    temporary.replace(job_root / "progress.json")
                    break
                except PermissionError:
                    if attempt == 39:
                        raise
                    time.sleep(0.05)

        from .models import Shot
        shots = [Shot(**shot) for shot in package["shots"]]
        finishing_look = package.get("finishing", {}).get("look", "filmic")
        media = CinematicRenderer(self.project_root).render(job_root, spec, shots, package["sound"], progress, shot_indexes, package.get("audio"), resume, finishing_look)
        screenplay = [f"{package['title']}\n{package['logline']}\n"]
        spoken_text_by_shot = media.get("audio", {}).get("spokenTextByShot") or {}
        for shot in shots:
            # The delivered screenplay must describe the audible cut, not restore words
            # that narration fitting removed from the soundtrack and captions.
            audible_voiceover = spoken_text_by_shot.get(str(shot.number), shot.voiceover)
            screenplay.extend([f"\n{shot.number:02d} · {shot.supporting_text} · {shot.duration:g}s", shot.headline, audible_voiceover, f"CAMERA: {shot.camera}", f"VISUAL: {shot.visual_prompt}"])
        (job_root / "screenplay.txt").write_text("\n".join(screenplay), encoding="utf-8")
        package["media"] = media
        package["agents"] = states
        if media["aiVideoShots"]:
            package["generationMode"] = "AI-generated video + local mastering"
        elif media["aiKeyframes"]:
            package["generationMode"] = "AI-generated images + local animation"
        elif any(agent.get("source") == "Connected AI" for agent in states):
            package["generationMode"] = "Connected AI writing + local production"
        else:
            package["generationMode"] = "Original local content + mastering"
        release = package.get("studioRelease")
        provenance = {
            "schema": "content-engine/provenance-v2",
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "productionId": job_root.name,
            "writingGeneration": {"mode": package["generationMode"], "model": spec.wan_writer or (os.environ.get("CONTENT_MACHINE_LLM_MODEL") if any(agent.get("source") == "Connected AI" for agent in states) else "Local deterministic five-agent planning"), "storyboardModel": spec.wan_writer or None, "agents": states},
            "autonomousIdeation": package.get("autonomy"),
            "userAssets": spec.asset_provenance,
            "brandKit": spec.brand_kit,
            "videoGeneration": {"mode": media["videoGenerationMode"], "shots": media["aiVideoShots"], "warnings": media["aiVideoWarnings"]},
            "continuityReview": media.get("continuity"),
            "continuityWarnings": media.get("continuityWarnings", []),
            "finishing": media.get("finishing"),
            "audioGeneration": media["audio"],
            "uploadedAudioAssets": package.get("audioAssets", {}),
            "productionDeclarations": (release or {}).get("declarations"),
            "humanApproval": (release or {}).get("humanApproval"),
            "approvalNotice": "No human release approval is recorded. Final delivery requires the studio release gate." if not release else "Human-attested release metadata; not automated legal, rights, accessibility, or creative certification.",
            "rightsNotice": "Rights confirmations are supplied by the user. Review provider terms, talent consent, music licenses, and brand permissions before distribution.",
        }
        (job_root / "provenance.json").write_text(json.dumps(provenance, indent=2, ensure_ascii=False), encoding="utf-8")
        (job_root / "package.json").write_text(json.dumps(package, indent=2, ensure_ascii=False), encoding="utf-8")
        assets = {"video": "master.mp4", "cleanMaster": "clean-master.mp4", "poster": "poster.jpg", "captions": "captions.srt", "score": "original-score.wav", "package": "package.json", "postCopy": "post-copy.txt", "provenance": "provenance.json", "mixedAudio": "mixed-audio.wav"}
        if package.get("autonomy"):
            assets["autonomousBrief"] = "autonomous-brief.json"
        if media.get("smoothPlayback"):
            assets["smoothPlayback"] = media["smoothPlayback"]["fileName"]
        if media.get("continuityReportName"):
            assets["continuityReport"] = media["continuityReportName"]
        manifest = {
            "schema": "content-machine/production-v1",
            "title": package["title"],
            "status": "ready",
            "assets": assets,
            "render": {"width": spec.dimensions[0], "height": spec.dimensions[1], "fps": 24, "codec": "h264", "audio": "aac", "durationSeconds": media["durationSeconds"]},
        }
        (job_root / "content-machine.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        return {"status": "completed", "package": package, "media": media, "elapsedSeconds": round(time.monotonic() - started, 2)}

    def deliver(self, job_root: Path, spec: ProductionSpec, package: dict[str, Any], settings: dict[str, Any]) -> dict[str, Any]:
        from .delivery import DeliveryExporter

        started = time.monotonic()
        states = package.get("agents", [])

        def progress(update: dict[str, Any]) -> None:
            payload = {"updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "agents": states, **update}
            temporary = job_root / "progress.tmp"
            temporary.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            temporary.replace(job_root / "progress.json")

        metadata = DeliveryExporter(self.project_root).export(job_root, spec, package, settings, progress)
        media = {**package.get("media", {}), "delivery": metadata}
        package["media"] = media
        package["deliverySettings"] = settings
        (job_root / "package.json").write_text(json.dumps(package, indent=2, ensure_ascii=False), encoding="utf-8")
        manifest_path = job_root / "content-machine.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["delivery"] = metadata
        manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        return {"status": "completed", "package": package, "media": media, "delivery": metadata, "elapsedSeconds": round(time.monotonic() - started, 2)}
