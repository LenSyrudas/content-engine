from __future__ import annotations

import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
from nvidia_thermal_probe import probe


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def main():
    target = ROOT / "release" / "verification-3.0.1.json"
    data = load(target)
    memory = load(ROOT / "diagnostics" / "soaks" / "13b-native-5min-bounded-v2" / "memory-pressure-analysis.json")
    thermal = load(ROOT / "diagnostics" / "soaks" / "2b-thermal-nvapi-smoke" / "soak-report.json")
    thermal_passed = load(ROOT / "diagnostics" / "soaks" / "2b-thermal-nvapi-cleared" / "soak-report.json")
    thermal_acceptance = load(ROOT / "diagnostics" / "soaks" / "2b-thermal-nvapi-cleared" / "acceptance-summary.json")
    deployment = load(ROOT / "diagnostics" / "deployment-acceptance-3.0.1-v4" / "deployment-acceptance-report.json")
    environment = load(ROOT / "diagnostics" / "final-environment-3.0.1-v4.json")
    assert thermal["thermalEvidence"]["samples"] == 29
    assert thermal["thermalEvidence"]["accepted"] is True
    assert thermal["status"] == "failed" and thermal["workload"]["completedJobs"] == 0
    assert thermal_passed["status"] == "passed" and thermal_passed["workload"]["completedJobs"] == 1
    assert thermal_acceptance["status"] == "passed" and all(thermal_acceptance["requiredChecks"].values())
    assert thermal_passed["thermalEvidence"]["accepted"] is True
    assert deployment["status"] == "failed" and deployment["error"].startswith("Installer exited 2")
    assert environment["managedServicesStopped"] is True
    assert environment["externalOllama"]["reachable"] is True
    assert environment["longForm13BPreflight"]["meetsConservativeTarget"] is False
    assert all(item["matchesRelease"] for item in environment["artifacts"])

    data["verifiedAt"] = "2026-12-05"
    data["verifiedAtUtc"] = environment["checkedAtUtc"]
    data["releaseStatus"] = "Engineering release candidate for controlled evaluation. Short native 2B generation with NVAPI thermal acceptance now passes; clean-image deployment, sustained 13B thermal/memory acceptance, trusted signing, update hosting, studio pilot, and per-production human approvals remain required."
    regression = data["finalValidation"]["pythonRegressions"]
    regression.update({"status": "passed", "tests": 42, "elapsedSeconds": 26.281, "lastRunAt": "2026-12-05", "note": "Full suite passed after the thermal, memory-analysis, and evidence updates. Application runtime code was not changed."})
    cleanup = data["finalValidation"]["cleanup"]
    cleanup.update({
        "managedDeploymentDriverActive": False,
        "managedSoakDriverActive": False,
        "managedProcessesFound": environment["managedProcesses"],
        "apiPort7497": environment["ports"]["7497"],
        "comfyPort8188": environment["ports"]["8188"],
        "installationRegistrations": environment["installationRegistrations"],
        "disposableFilesFullyRemoved": environment["disposableFilesFullyRemoved"],
        "residualFiles": environment["residualFiles"],
        "residualFileLockHolders": environment["residualFileLockHolders"],
        "residualReason": "Reproduced external Kimi desktop-host PID 6900 locks on the v4 disposable archives; no unrelated process was terminated and no forced handle closure was attempted.",
        "externalOllama": {**environment["externalOllama"], "url": "http://127.0.0.1:11434/api/version", "preserved": True},
        "environmentReport": str(ROOT / "diagnostics" / "final-environment-3.0.1-v4.json"),
    })

    five_minute = data["nativeSoaks"]["native13BFiveMinute"]
    five_minute["memoryPressure"] = {
        "systemTotalMemoryBytes": memory["systemTotalMemoryBytes"]["maximum"],
        "systemFreeMemoryMinimumBytes": memory["systemFreeMemoryBytes"]["minimum"],
        "systemFreeMemoryAverageBytes": memory["systemFreeMemoryBytes"]["average"],
        "applicationWorkingSetMaximumBytes": memory["appWorkingSetBytes"]["maximum"],
        "applicationPrivateMemoryMaximumBytes": memory["appPrivateMemoryBytes"]["maximum"],
        "applicationPrivateMemoryFinalBytes": memory["appPrivateMemoryBytes"]["last"],
        "applicationHandleMaximum": memory["appHandleCount"]["maximum"],
        "freePhysicalMemoryThresholds": memory["freePhysicalMemoryThresholds"],
        "lateRunTrends": memory["lateRunTrends"],
        "postFirstJobAssessmentAvailable": False,
        "reason": "Only one job completed; post-first-job repeated-workload analysis is unavailable.",
        "interpretation": "Late-run private commit and handle slopes broadly flatten, arguing against an unbounded late-run leak, but severe physical-memory pressure remains. This is not a controlled leak diagnosis or approval for unattended hour-scale production.",
        "analysisJson": memory["sourceTelemetry"].replace("telemetry.jsonl", "memory-pressure-analysis.json"),
        "analysisMarkdown": memory["sourceTelemetry"].replace("telemetry.jsonl", "memory-pressure-analysis.md"),
        "proposedPreflight": memory["proposedPreflight"],
    }
    five_minute["historicalGpuTemperatureSamples"] = 0
    five_minute["thermalApprovalGranted"] = False

    failed_evidence = thermal["thermalEvidence"]
    passed_evidence = thermal_passed["thermalEvidence"]
    passed_job = thermal_passed["jobs"][0]
    data["thermalEvidence"] = {
        "status": "short-2b-generation-and-thermal-passed-sustained-13b-open",
        "approvalGranted": False,
        "nvidiaSmiExitCode": 255,
        "nvidiaSmiError": "Failed to initialize NVML: Unknown Error",
        "windowsThermalCounters": "unsupported",
        "msAcpiThermalZoneTemperature": "unsupported",
        "currentNvapiProbe": probe(),
        "runnerIntegration": {
            "implemented": True,
            "nvapiFirstWithNvidiaSmiFallback": True,
            "perIntervalTemperatureSourceAndAdapterSamples": True,
            "privateCommitHandleAndSystemCommitMetrics": True,
            "requiredThermalOption": "--require-thermal",
            "maximumTemperatureOption": "--max-gpu-temperature",
            "engineeringLimitIsNotStudioApproval": True,
        },
        "initialFailed2BCampaign": {
            "runRoot": str(ROOT / "diagnostics" / "soaks" / "2b-thermal-nvapi-smoke"),
            "status": thermal["status"],
            "completedJobs": thermal["workload"]["completedJobs"],
            "retries": thermal["workload"]["retries"],
            "failure": "ComfyUI CLIPTextEncode could not allocate an 83886080-byte tensor because GPU video memory was unavailable.",
            "temperatureSamples": failed_evidence["samples"],
            "temperatureCelsius": failed_evidence["temperatureCelsius"],
            "cleanupVerified": thermal["cleanup"]["servicesStopped"],
            "report": str(ROOT / "diagnostics" / "soaks" / "2b-thermal-nvapi-smoke" / "soak-report.json"),
        },
        "short2BCampaign": {
            "runRoot": str(ROOT / "diagnostics" / "soaks" / "2b-thermal-nvapi-cleared"),
            "status": thermal_passed["status"],
            "goalReached": thermal_passed["goalReached"],
            "activeSeconds": thermal_passed["elapsedActiveSeconds"],
            "projectId": passed_job["productionId"],
            "completedJobs": thermal_passed["workload"]["completedJobs"],
            "completedShots": thermal_passed["workload"]["completedShots"],
            "decodedNativeFrames": thermal_passed["workload"]["completedNativeFrames"],
            "retries": thermal_passed["workload"]["retries"],
            "validMasterProduced": True,
            "masterSha256": passed_job["masterSha256"],
            "allMediaAndNativeClipChecksPassed": thermal_acceptance["requiredChecks"]["allMediaChecksPassed"] and thermal_acceptance["requiredChecks"]["allNativeClipChecksPassed"],
            "continuityReviewJobs": thermal_passed["workload"]["continuityReviewJobs"],
            "temperatureSamples": passed_evidence["samples"],
            "temperatureCelsius": passed_evidence["temperatureCelsius"],
            "sources": passed_evidence["sources"],
            "configuredMaximumCelsius": passed_evidence["configuredMaximumCelsius"],
            "withinConfiguredLimit": passed_evidence["withinConfiguredLimit"],
            "thermalProbeErrors": len(passed_evidence["errors"]),
            "telemetryErrors": len(thermal_passed["telemetry"]["telemetryErrors"]),
            "applicationPrivateMemoryMaximumBytes": thermal_passed["telemetry"]["appPrivateMemoryBytes"]["maximum"],
            "cleanupVerified": thermal_passed["cleanup"]["servicesStopped"],
            "report": str(ROOT / "diagnostics" / "soaks" / "2b-thermal-nvapi-cleared" / "soak-report.json"),
            "acceptanceSummary": str(ROOT / "diagnostics" / "soaks" / "2b-thermal-nvapi-cleared" / "acceptance-summary.json"),
        },
        "sustained13BScheduling": {
            "status": "not-started-insufficient-conservative-memory-headroom",
            "observedFreeCommitGiB": environment["longForm13BPreflight"]["observedFreeCommitGiB"],
            "observedFreePhysicalMemoryGiB": environment["longForm13BPreflight"]["observedFreePhysicalMemoryGiB"],
            "proposedMinimumFreeCommitGiB": 113,
            "proposedMinimumFreePhysicalMemoryGiB": 48,
            "meetsConservativeTarget": environment["longForm13BPreflight"]["meetsConservativeTarget"],
            "note": "No sustained 13B run was launched after the short 2B pass because observed headroom remained below the operator target.",
        },
        "historical13BTemperatureHistoryAvailable": False,
        "note": "NVAPI works despite broken NVML. Short native 2B generation and its engineering thermal gate pass. This is not sustained 13B thermal approval, human creative approval, or studio authorization. DirectML counters are not temperature evidence.",
    }

    data["deploymentAcceptance"] = {
        "status": "failed-blocked-by-reproduced-external-file-lock",
        "runRoot": str(ROOT / "diagnostics" / "deployment-acceptance-3.0.1-v4"),
        "scope": deployment["scope"],
        "passedScenarios": [*deployment["scenarios"].keys(), "externalOllamaPreserved"],
        "failedScenario": "upgradeInstall",
        "installerExitCode": 2,
        "lockedFiles": ["resources\\app.asar", "resources\\default_app.asar"],
        "lockHolder": {
            "application": "Kimi",
            "pid": 6900,
            "persistentAcrossUpgradeFailureAndSupportedUninstall": True,
            "terminatedByAcceptance": False,
            "forcedHandleClosureAttempted": False,
        },
        "unverifiedOrFailedLifecycleScenarios": [
            "upgradedProduction", "upgradePreservation and sentinel retention", "upgradeUninstall",
            "rollbackInstall and rollbackProduction", "rollbackPreservation", "rollbackUninstall",
            "uninstallDataRetention", "reinstall and reinstalledProduction", "reinstallPreservation", "finalUninstall",
        ],
        "cleanup": {
            "installationRegistrationsAfter": environment["installationRegistrations"],
            "residualLockedArchives": len(environment["residualFiles"]),
            "fullyCleaned": environment["disposableFilesFullyRemoved"],
        },
        "customNsisFallbackValidated": False,
        "preservationChecksWeakened": False,
        "requiredNextAcceptance": "Repeat the complete deployment matrix on a supported clean studio image without the external handle holder; require every lifecycle scenario to pass.",
        "report": str(ROOT / "diagnostics" / "deployment-acceptance-3.0.1-v4" / "deployment-acceptance-report.json"),
        "environmentAudit": str(ROOT / "diagnostics" / "final-environment-3.0.1-v4.json"),
        "supersedes": str(ROOT / "diagnostics" / "deployment-acceptance-3.0.1-v3" / "deployment-acceptance-report.json"),
    }
    data["externalApprovalGates"]["thermalAuthorization"] = "required-short-2b-engineering-gate-passed-sustained-13b-campaign-not-run"
    data["externalApprovalGates"]["memoryHeadroomInvestigation"] = "required-short-2b-passed-sustained-13b-blocked-by-insufficient-conservative-headroom"
    data["followUpValidation"] = {
        "applicationRuntimeCodeChanged": False,
        "desktopArtifactsRebuilt": False,
        "artifactHashesRechecked": True,
        "thermalProbeAndRunnerSyntaxPassed": True,
        "short2BThermalGenerationAcceptance": "passed-independent-media-native-clip-thermal-and-cleanup-checks",
        "sustained13BCampaignStarted": False,
        "sustained13BBlocker": "Observed free commit and physical RAM remained below the conservative 113 GiB / 48 GiB operator preflight target.",
        "memoryAnalysisReproducibleCommand": "python tests/memory_pressure_analysis.py --run-root diagnostics/soaks/13b-native-5min-bounded-v2",
        "environmentAuditCommand": "python tests/release_environment_check.py --deployment-run-root diagnostics/deployment-acceptance-3.0.1-v4 --soak-run-root diagnostics/soaks/2b-thermal-nvapi-cleared --output diagnostics/final-environment-3.0.1-v4.json",
        "newOrUpdatedTestTools": [
            "tests/nvidia_thermal_probe.py", "tests/studio_soak_runner.mjs", "tests/soak_evidence.py",
            "tests/memory_pressure_analysis.py", "tests/release_environment_check.py",
        ],
    }
    data["verdict"] = "Substantial generation, recovery, delivery, four-hour 13B, and five-minute native 13B technical evidence is complete. Short native 2B generation now passes with NVAPI thermal evidence and independently verified media, native clips, hashes, and cleanup. The application is not unconditionally studio-ready or cinema-level approved: deployment remains blocked by external file locks, sustained 13B thermal/memory acceptance was not started because workstation headroom remains below the conservative target, binaries are unsigned, updates are unconfigured, and human creative/compliance approvals remain required."
    target.write_text(json.dumps(data, indent=2), encoding="utf-8")
    print(json.dumps({"updated": str(target), "verifiedAt": data["verifiedAt"], "regressions": data["finalValidation"]["pythonRegressions"], "thermalStatus": data["thermalEvidence"]["status"], "deploymentStatus": data["deploymentAcceptance"]["status"]}, indent=2))


if __name__ == "__main__":
    main()
