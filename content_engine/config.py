from __future__ import annotations

import os
from pathlib import Path


def load_provider_config(project_root: Path) -> None:
    """Load optional provider settings without exposing credentials to the UI."""
    env_path = project_root / ".env"
    if not env_path.exists():
        return
    for line in env_path.read_text(encoding="utf-8").splitlines():
        if line and not line.lstrip().startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip())
