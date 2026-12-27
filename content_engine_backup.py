from __future__ import annotations

import hashlib
import json
import os
import shutil
import sys
import time
import uuid
import zipfile
from pathlib import Path, PurePosixPath


def digest(path: Path) -> str:
    value = hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(1024 * 1024):
            value.update(chunk)
    return value.hexdigest()


def included_files(root: Path) -> list[Path]:
    files = []
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        relative = path.relative_to(root)
        if relative.parts[0] in {"versions"} or path.name in {"backup.zip", "backup.rendering.zip", "backup-manifest.json"}:
            continue
        if path.suffix in {".tmp"} or ".rendering." in path.name:
            continue
        files.append(path)
    return sorted(files)


def create_backup(root: Path) -> dict:
    project = json.loads((root / "project.json").read_text(encoding="utf-8"))
    if project.get("status") == "running":
        raise ValueError("Finish or cancel the production before creating a backup.")
    manifest = {
        "schema": "content-engine/project-backup-v1",
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "productionId": project["id"],
        "files": {},
    }
    files = included_files(root)
    for path in files:
        manifest["files"][path.relative_to(root).as_posix()] = digest(path)
    manifest_path = root / "backup-manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    archive = root / "backup.zip"
    temporary = root / "backup.rendering.zip"
    with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as bundle:
        bundle.write(manifest_path, "backup-manifest.json")
        for path in files:
            bundle.write(path, path.relative_to(root).as_posix())
    temporary.replace(archive)
    return {"status": "completed", "fileName": archive.name, "sizeBytes": archive.stat().st_size, "files": len(files) + 1}


def restore_backup(archive: Path, projects_root: Path) -> dict:
    new_id = str(uuid.uuid4())
    temporary = projects_root / f".restore-{new_id}"
    destination = projects_root / new_id
    temporary.mkdir(parents=True, exist_ok=False)
    try:
        maximum_bytes = max(1024 ** 3, int(os.environ.get("CONTENT_ENGINE_RESTORE_MAX_BYTES", str(32 * 1024 ** 3))))
        maximum_files = max(100, int(os.environ.get("CONTENT_ENGINE_RESTORE_MAX_FILES", "10000")))
        with zipfile.ZipFile(archive) as bundle:
            infos = bundle.infolist()
            uncompressed = sum(info.file_size for info in infos)
            compressed = sum(info.compress_size for info in infos)
            if len(infos) > maximum_files or uncompressed > maximum_bytes:
                raise ValueError(f"The backup exceeds the configured restore safety limit ({maximum_files} files, {maximum_bytes // 1024 ** 3} GB uncompressed).")
            if uncompressed > 100 * 1024 ** 2 and compressed and uncompressed / compressed > 1000:
                raise ValueError("The backup has an unsafe compression ratio.")
            free = shutil.disk_usage(projects_root).free
            required = uncompressed + archive.stat().st_size + 512 * 1024 ** 2
            if required > free:
                raise ValueError(f"Insufficient disk space to restore safely: {required / 1024 ** 3:.1f} GB required, {free / 1024 ** 3:.1f} GB available.")
            names = {info.filename for info in infos}
            if not {"project.json", "spec.json", "backup-manifest.json"}.issubset(names):
                raise ValueError("This is not a complete Content Engine project backup.")
            for info in infos:
                pure = PurePosixPath(info.filename)
                if pure.is_absolute() or ".." in pure.parts or not pure.parts or "\\" in info.filename or (len(info.filename) > 1 and info.filename[1] == ":"):
                    raise ValueError("The backup contains an unsafe file path.")
            bundle.extractall(temporary)
        manifest = json.loads((temporary / "backup-manifest.json").read_text(encoding="utf-8"))
        if manifest.get("schema") != "content-engine/project-backup-v1":
            raise ValueError("The backup format is not supported.")
        for name, expected in manifest["files"].items():
            pure = PurePosixPath(name)
            if pure.is_absolute() or ".." in pure.parts or not pure.parts:
                raise ValueError("The backup manifest contains an unsafe file path.")
            path = temporary / pure
            if not path.is_file() or digest(path) != expected:
                raise ValueError(f"Backup integrity verification failed for {name}.")
        project = json.loads((temporary / "project.json").read_text(encoding="utf-8"))
        if project.get("status") == "running":
            raise ValueError("A running production cannot be restored. Cancel it before creating the backup.")
        project.update({
            "id": new_id,
            "importedFrom": manifest.get("productionId"),
            "importedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "queueState": None,
            "operation": None,
            "error": None,
            "studioApproval": None,
        })
        if isinstance(project.get("package"), dict):
            project["package"].pop("studioRelease", None)
        package_path = temporary / "package.json"
        if package_path.is_file():
            package = json.loads(package_path.read_text(encoding="utf-8"))
            package.pop("studioRelease", None)
            package_path.write_text(json.dumps(package, indent=2), encoding="utf-8")
        (temporary / "project.json").write_text(json.dumps(project, indent=2), encoding="utf-8")
        (temporary / "result.json").unlink(missing_ok=True)
        (temporary / "progress.json").unlink(missing_ok=True)
        (temporary / "studio-release.json").unlink(missing_ok=True)
        provenance_path = temporary / "provenance.json"
        if provenance_path.is_file():
            provenance = json.loads(provenance_path.read_text(encoding="utf-8"))
            provenance["humanApproval"] = None
            provenance["approvalNotice"] = "No human release approval is recorded. Final delivery requires a new review of this restored production."
            provenance_path.write_text(json.dumps(provenance, indent=2), encoding="utf-8")
        temporary.rename(destination)
        return {"status": "completed", "id": new_id}
    except Exception:
        shutil.rmtree(temporary, ignore_errors=True)
        raise


def main() -> int:
    try:
        operation = sys.argv[1]
        if operation == "backup":
            result = create_backup(Path(sys.argv[2]).resolve())
        elif operation == "restore":
            result = restore_backup(Path(sys.argv[2]).resolve(), Path(sys.argv[3]).resolve())
        else:
            raise ValueError("Choose backup or restore.")
        print(json.dumps(result))
        return 0
    except Exception as exc:
        print(json.dumps({"status": "failed", "error": f"{type(exc).__name__}: {exc}"}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
