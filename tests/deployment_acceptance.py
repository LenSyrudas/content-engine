import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


def now():
    return datetime.now(timezone.utc).isoformat()


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def project_manifest(data_root):
    projects = data_root / "workspace" / "content_engine" / "projects"
    result = {}
    if not projects.exists():
        return result
    for project in sorted(projects.iterdir()):
        if not project.is_dir():
            continue
        record = {}
        for name in ("project.json", "master.mp4", "clean-master.mp4", "provenance.json"):
            path = project / name
            if path.exists():
                record[name] = {"bytes": path.stat().st_size, "sha256": sha256(path)}
        result[project.name] = record
    return result


def ollama_status():
    try:
        with urllib.request.urlopen("http://127.0.0.1:11434/api/version", timeout=3) as response:
            return {"reachable": response.status == 200, "httpStatus": response.status}
    except Exception as error:
        return {"reachable": False, "error": str(error)}


def powershell_json(script):
    result = subprocess.run(["powershell", "-NoProfile", "-Command", script], capture_output=True, text=True, timeout=30)
    if result.returncode:
        return {"error": result.stderr.strip()}
    try:
        return json.loads(result.stdout)
    except Exception:
        return {"raw": result.stdout.strip()}


def signature(path):
    escaped = str(path).replace("'", "''")
    return powershell_json(f"Get-AuthenticodeSignature -FilePath '{escaped}' | Select-Object Status,StatusMessage,SignerCertificate | ConvertTo-Json -Depth 3")


def installed_version(executable):
    escaped = str(executable).replace("'", "''")
    return powershell_json(f"(Get-Item '{escaped}').VersionInfo | Select-Object ProductVersion,FileVersion | ConvertTo-Json")


def existing_installations():
    script = "$paths = @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); @(Get-ItemProperty $paths -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match '^Content Engine( [0-9]+\\.[0-9]+\\.[0-9]+)?$' -and $_.UninstallString -like '*Uninstall Content Engine.exe*' } | Select-Object DisplayName,DisplayVersion,InstallLocation,UninstallString) | ConvertTo-Json"
    result = powershell_json(script)
    if isinstance(result, list):
        return result
    if result.get("error"):
        raise RuntimeError(f"Could not inspect existing installations: {result['error']}")
    if "raw" in result:
        if result["raw"]:
            raise RuntimeError(f"Unexpected installation inspection output: {result['raw']}")
        return []
    return result if isinstance(result, list) else [result]


def wait_for(path, timeout=120):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.exists():
            return
        time.sleep(1)
    raise TimeoutError(f"Timed out waiting for {path}")


def run_installer(installer, install_root):
    result = subprocess.run([str(installer), "/S", f"/D={install_root}"], capture_output=True, text=True, timeout=180)
    if result.returncode:
        raise RuntimeError(f"Installer exited {result.returncode}: {result.stdout}\n{result.stderr}")
    executable = install_root / "Content Engine.exe"
    wait_for(executable)
    return executable


def run_uninstaller(install_root):
    candidates = [install_root / "Uninstall Content Engine.exe", install_root / "Uninstall.exe"]
    uninstaller = next((path for path in candidates if path.exists()), None)
    if not uninstaller:
        raise FileNotFoundError(f"No uninstaller found in {install_root}")
    result = subprocess.run([str(uninstaller), "/S"], capture_output=True, text=True, timeout=180)
    if result.returncode:
        raise RuntimeError(f"Uninstaller exited {result.returncode}: {result.stdout}\n{result.stderr}")
    deadline = time.monotonic() + 120
    executable = install_root / "Content Engine.exe"
    while executable.exists() and time.monotonic() < deadline:
        time.sleep(1)
    if executable.exists():
        raise RuntimeError(f"Uninstaller returned but left the application executable at {executable}")
    remaining = [str(path) for path in install_root.rglob("*") if path.is_file()] if install_root.exists() else []
    if remaining:
        raise RuntimeError(f"Uninstaller returned but left application files: {remaining}")
    return {"exitCode": result.returncode, "applicationRemoved": True, "applicationFilesRemaining": []}


def run_smoke(executable, data_root, report_path, screenshot_path, seconds):
    report_path.parent.mkdir(parents=True, exist_ok=True)
    if report_path.exists():
        report_path.unlink()
    env = {
        **os.environ,
        "CONTENT_ENGINE_DESKTOP_SMOKE": "1",
        "CONTENT_ENGINE_DESKTOP_CONTENT_SMOKE": "1",
        "CONTENT_ENGINE_DESKTOP_SMOKE_DURATION": str(seconds),
        "CONTENT_ENGINE_DESKTOP_DATA_DIR": str(data_root),
        "CONTENT_ENGINE_DESKTOP_SMOKE_REPORT": str(report_path),
        "CONTENT_ENGINE_DESKTOP_SMOKE_SCREENSHOT": str(screenshot_path),
        "CONTENT_ENGINE_LOCAL_SERVICES_ROOT": str(report_path.parent / "local-services"),
        "CONTENT_MACHINE_LLM_API_KEY": "",
        "CONTENT_MACHINE_IMAGE_API_KEY": "",
        "CONTENT_ENGINE_VIDEO_API_KEY": "",
        "CONTENT_ENGINE_AUDIO_API_KEY": "",
        "RUNWAYML_API_SECRET": "",
        "CONTENT_ENGINE_LOCAL_VOICE_BASE_URL": "",
    }
    env.pop("ELECTRON_RUN_AS_NODE", None)
    process = subprocess.Popen([str(executable)], cwd=report_path.parent, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        output, _ = process.communicate(timeout=280)
    except subprocess.TimeoutExpired:
        subprocess.run(["taskkill", "/pid", str(process.pid), "/T", "/F"], capture_output=True)
        process.kill()
        raise
    (report_path.parent / f"{report_path.stem}.log").write_text(output, encoding="utf-8")
    if process.returncode:
        raise RuntimeError(f"Desktop smoke exited {process.returncode}: {output[-6000:]}")
    result = json.loads(report_path.read_text(encoding="utf-8"))
    generation = result.get("contentGeneration", {})
    checks = {
        "packaged": result.get("packaged") is True,
        "standalone": result.get("hasContentEngine") is True and not result.get("hasEditor"),
        "healthy": bool(result.get("health", {}).get("ready")),
        "fiveAgents": generation.get("agents") == 5,
        "completed": generation.get("status") == "completed",
        "duration": generation.get("durationSeconds") == seconds,
        "validMaster": generation.get("videoBytes", 0) > 1000,
    }
    if not all(checks.values()):
        raise RuntimeError(f"Desktop acceptance failed: {checks}: {result}")
    return {"checks": checks, "projectId": generation["projectId"], "durationSeconds": generation["durationSeconds"], "videoBytes": generation["videoBytes"], "report": str(report_path), "screenshot": str(screenshot_path)}


def compare_manifests(before, after, description):
    missing = [project for project in before if project not in after]
    changed = []
    for project, files in before.items():
        for name, record in files.items():
            if after.get(project, {}).get(name) != record:
                changed.append({"projectId": project, "file": name})
    return {"description": description, "preUpgradeProjects": len(before), "postUpgradeProjects": len(after), "missingProjects": missing, "changedPreUpgradeFiles": changed, "passed": not missing and not changed}


def main():
    parser = argparse.ArgumentParser(description="Run isolated portable, custom-path, upgrade, rollback, and reinstall acceptance.")
    parser.add_argument("--portable", required=True)
    parser.add_argument("--installer", required=True)
    parser.add_argument("--previous-installer", required=True)
    parser.add_argument("--run-root", default="diagnostics/deployment-acceptance-3.0.1")
    args = parser.parse_args()
    portable = Path(args.portable).resolve()
    installer = Path(args.installer).resolve()
    previous = Path(args.previous_installer).resolve()
    run_root = Path(args.run_root)
    if not run_root.is_absolute():
        run_root = ROOT / run_root
    run_root = run_root.resolve()
    run_root.mkdir(parents=True, exist_ok=True)
    report = {
        "schema": "content-engine/deployment-acceptance-v1",
        "startedAt": now(),
        "status": "running",
        "scope": "Existing-workstation isolated acceptance; not a clean studio image or trusted-signing test.",
        "artifacts": {},
        "scenarios": {},
        "limitations": [
            "No clean workstation image was supplied; installation evidence is from an isolated custom path on this workstation.",
            "Unsigned artifacts do not pass trusted Authenticode or SmartScreen acceptance.",
            "No update hosting is configured; signed update discovery, download, tamper rejection, and update rollback remain untested.",
            "Network connectivity was not disabled workstation-wide; provider-free local production is tested, not a certified offline image.",
        ],
        "externalOllamaBefore": ollama_status(),
        "preExistingInstallations": existing_installations(),
    }
    for kind, path in (("portable", portable), ("installer", installer), ("previousInstaller", previous)):
        report["artifacts"][kind] = {"path": str(path), "bytes": path.stat().st_size, "sha256": sha256(path), "signature": signature(path)}
    try:
        portable_data = run_root / "portable-data"
        report["scenarios"]["portable"] = run_smoke(portable, portable_data, run_root / "portable-smoke.json", run_root / "portable-smoke.png", 8)
        preexisting = report["preExistingInstallations"]
        if preexisting:
            report["scenarios"]["installationCampaign"] = {"status": "blocked", "reason": "A pre-existing Content Engine installation was detected; it was not modified."}
            report["status"] = "partial"
        else:
            install_root = run_root / "installed with spaces" / "Content Engine"
            data_root = run_root / "retained-production-data"
            executable = run_installer(previous, install_root)
            report["scenarios"]["previousVersionCustomPathInstall"] = {"status": "passed", "path": str(install_root), "version": installed_version(executable)}
            report["scenarios"]["previousVersionProduction"] = run_smoke(executable, data_root, run_root / "previous-production.json", run_root / "previous-production.png", 2)
            before = project_manifest(data_root)
            sentinel = data_root / "upgrade-sentinel.txt"
            sentinel.write_text("Retain this isolated deployment-acceptance file.\n", encoding="utf-8")
            executable = run_installer(installer, install_root)
            report["scenarios"]["upgradeInstall"] = {"status": "passed", "path": str(install_root), "version": installed_version(executable), "pathContainsSpaces": " " in str(install_root)}
            report["scenarios"]["upgradedProduction"] = run_smoke(executable, data_root, run_root / "upgraded-production.json", run_root / "upgraded-production.png", 30)
            after = project_manifest(data_root)
            report["scenarios"]["upgradePreservation"] = compare_manifests(before, after, "2.9.0 to current-version project and master preservation")
            report["scenarios"]["upgradePreservation"]["sentinelRetained"] = sentinel.exists()
            if not report["scenarios"]["upgradePreservation"]["passed"] or not sentinel.exists():
                raise RuntimeError("Upgrade preservation failed.")
            rollback_data = run_root / "rollback-data-copy"
            shutil.copytree(data_root, rollback_data)
            rollback_before = project_manifest(rollback_data)
            report["scenarios"]["upgradeUninstall"] = run_uninstaller(install_root)
            executable = run_installer(previous, install_root)
            report["scenarios"]["rollbackInstall"] = {"status": "passed", "version": installed_version(executable), "usesDisposableDataCopy": True}
            report["scenarios"]["rollbackProduction"] = run_smoke(executable, rollback_data, run_root / "rollback-production.json", run_root / "rollback-production.png", 2)
            report["scenarios"]["rollbackPreservation"] = compare_manifests(rollback_before, project_manifest(rollback_data), "Rollback on a disposable copy of upgraded data")
            if not report["scenarios"]["rollbackPreservation"]["passed"]:
                raise RuntimeError("Rollback preservation failed.")
            report["scenarios"]["rollbackUninstall"] = run_uninstaller(install_root)
            retained_after_uninstall = project_manifest(data_root)
            report["scenarios"]["uninstallDataRetention"] = compare_manifests(after, retained_after_uninstall, "Uninstallation must not remove separately retained project data")
            if not report["scenarios"]["uninstallDataRetention"]["passed"]:
                raise RuntimeError("Uninstallation changed retained production data.")
            executable = run_installer(installer, install_root)
            report["scenarios"]["reinstall"] = {"status": "passed", "version": installed_version(executable)}
            report["scenarios"]["reinstalledProduction"] = run_smoke(executable, data_root, run_root / "reinstalled-production.json", run_root / "reinstalled-production.png", 2)
            report["scenarios"]["reinstallPreservation"] = compare_manifests(retained_after_uninstall, project_manifest(data_root), "Reinstall with retained production data")
            if not report["scenarios"]["reinstallPreservation"]["passed"]:
                raise RuntimeError("Reinstall changed retained production data.")
            report["scenarios"]["finalUninstall"] = run_uninstaller(install_root)
            report["scenarios"]["installationCampaign"] = {"status": "passed", "customPath": str(install_root), "cleanedUp": not (install_root / "Content Engine.exe").exists()}
            report["status"] = "passed"
    except Exception as error:
        report["status"] = "failed"
        report["error"] = str(error)
        raise
    finally:
        report["updatedAt"] = now()
        report["externalOllamaAfter"] = ollama_status()
        report["externalOllamaPreserved"] = report["externalOllamaBefore"].get("reachable") and report["externalOllamaAfter"].get("reachable")
        if not report["externalOllamaPreserved"] and report["status"] == "passed":
            report["status"] = "failed"
            report["error"] = "The pre-existing external Ollama service was not preserved."
        (run_root / "deployment-acceptance-report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(json.dumps({"status": report["status"], "scenarios": list(report["scenarios"]), "externalOllamaPreserved": report["externalOllamaPreserved"], "report": str(run_root / "deployment-acceptance-report.json")}, indent=2))


if __name__ == "__main__":
    main()
