from __future__ import annotations

import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def load_provider_config(project_root: Path) -> None:
    """Load optional provider settings without exposing credentials to the UI."""
    env_path = project_root / ".env"
    if not env_path.exists():
        return
    for line in env_path.read_text(encoding="utf-8").splitlines():
        if line and not line.lstrip().startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip())


def loopback_endpoint(value: str) -> str:
    """Normalize a loopback service URL; anything remote is ignored and warned about.

    Content Engine is strictly local-only: model services run on this machine, so a
    legacy remote endpoint can never make the engine contact a cloud provider."""
    candidate = (value or "").strip().rstrip("/")
    if not candidate:
        return ""
    parsed = urlsplit(candidate)
    if parsed.scheme not in {"http", "https"} or parsed.hostname not in LOOPBACK_HOSTS or parsed.username or parsed.password:
        print(f"Ignoring non-local model endpoint {candidate!r}: Content Engine only connects to loopback services on this machine.", file=sys.stderr, flush=True)
        return ""
    return candidate
