from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import socket
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
from deployment_acceptance import existing_installations, ollama_status, powershell_json
from managed_deployment_acceptance import load as load_driver
from restart_manager_locks import processes_locking


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def port_open(port):
    with socket.socket() as connection:
        connection.settimeout(1)
        return connection.connect_ex(("127.0.0.1", port)) == 0


def main():
    parser = argparse.ArgumentParser(description="Record final Content Engine acceptance-environment checks without changing processes.")
    parser.add_argument("--deployment-run-root", required=True)
    parser.add_argument("--soak-run-root", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    deployment_root = Path(args.deployment_run_root).resolve()
    soak_root = Path(args.soak_run_root).resolve()
    install_root = deployment_root / "installed with spaces" / "Content Engine"
    residual = sorted(str(path) for path in install_root.rglob("*") if path.is_file()) if install_root.exists() else []
    lock_holders = {}
    for path in residual:
        try:
            lock_holders[path] = processes_locking([Path(path)])
        except Exception as error:
            lock_holders[path] = {"error": str(error)}
    expected = {
        ROOT / "release" / "ContentEngine-3.0.1.exe": (156939421, "31896b20646f203310ec2ad0fa19b801684dce7bb6f223eb6d648d75896d37b7"),
        ROOT / "release" / "ContentEngine-Setup-3.0.1.exe": (174922596, "42b9ac9dddf1ecb369c5ccf43ab6d004456bff965f1a431b711a97d1510bb1bd"),
    }
    artifacts = []
    for path, (size, digest) in expected.items():
        actual = sha256(path)
        artifacts.append({"path": str(path), "bytes": path.stat().st_size, "sha256": actual, "matchesRelease": path.stat().st_size == size and actual == digest})
    escaped_root = str(ROOT).replace("'", "''")
    process_script = f"$root = '{escaped_root}'; @(Get-CimInstance Win32_Process | Where-Object {{ $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($root) -and ($_.CommandLine -match 'server[/\\\\]index\\.mjs|ComfyUI-DirectML|studio_soak_runner|deployment_acceptance') }} | Select-Object ProcessId,ParentProcessId,Name,CommandLine) | ConvertTo-Json -Depth 3"
    managed_processes = powershell_json(process_script)
    if isinstance(managed_processes, dict) and (not managed_processes or managed_processes.get("raw") == ""):
        managed_processes = []
    elif isinstance(managed_processes, dict) and "ProcessId" in managed_processes:
        managed_processes = [managed_processes]
    elif not isinstance(managed_processes, list):
        managed_processes = [managed_processes]
    ports = {str(port): "open" if port_open(port) else "closed" for port in (7497, 8188)}
    registrations = existing_installations()
    drivers = {str(path): load_driver(path) for path in (deployment_root, soak_root)}
    resource_script = "$os=Get-CimInstance Win32_OperatingSystem; [pscustomobject]@{FreePhysicalMemoryBytes=[double]$os.FreePhysicalMemory*1024;FreeCommitBytes=[double]$os.FreeVirtualMemory*1024;TotalCommitBytes=[double]$os.TotalVirtualMemorySize*1024;ExternalLlamaServers=@(Get-Process -Name llama-server -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,@{N='PrivateMemoryBytes';E={[double]$_.PrivateMemorySize64}})} | ConvertTo-Json -Depth 4"
    headroom = powershell_json(resource_script)
    free_commit_gib = headroom.get("FreeCommitBytes", 0) / 1024 ** 3
    free_physical_gib = headroom.get("FreePhysicalMemoryBytes", 0) / 1024 ** 3
    result = {
        "schema": "content-engine/final-environment-check-v1",
        "checkedAtUtc": datetime.now(timezone.utc).isoformat(),
        "artifacts": artifacts,
        "installationRegistrations": registrations,
        "residualFiles": residual,
        "residualFileLockHolders": lock_holders,
        "disposableFilesFullyRemoved": not residual,
        "managedDrivers": drivers,
        "managedProcesses": managed_processes,
        "ports": ports,
        "managedServicesStopped": all(value == "closed" for value in ports.values()) and not managed_processes,
        "externalOllama": ollama_status(),
        "workstationHeadroom": headroom,
        "longForm13BPreflight": {
            "proposedMinimumFreeCommitGiB": 113,
            "proposedMinimumFreePhysicalMemoryGiB": 48,
            "observedFreeCommitGiB": free_commit_gib,
            "observedFreePhysicalMemoryGiB": free_physical_gib,
            "meetsConservativeTarget": free_commit_gib >= 113 and free_physical_gib >= 48,
            "implementedInProduct": False,
            "note": "Operator recommendation only; failure to meet it blocks scheduling the repeated hour-scale 13B campaign, not short tests.",
        },
        "notes": [
            "No unrelated application was terminated and no forced handle closure was attempted.",
            "Residual deployment files are an open external-lock blocker, not accepted cleanup.",
            "Ollama is external and is expected to remain available; ports 7497 and 8188 are managed test services and must be closed.",
        ],
    }
    output = Path(args.output)
    if not output.is_absolute():
        output = ROOT / output
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
