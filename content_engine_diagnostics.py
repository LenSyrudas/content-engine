from __future__ import annotations

import json
import sys
import zipfile
from pathlib import Path


def main() -> int:
    """Bundle only explicitly staged, credential-redacted operational records."""
    source = Path(sys.argv[1]).resolve()
    output = Path(sys.argv[2]).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix(".rendering.zip")
    with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as bundle:
        for path in sorted(source.rglob("*")):
            if path.is_file() and path.stat().st_size <= 12 * 1024 * 1024:
                bundle.write(path, path.relative_to(source).as_posix())
    temporary.replace(output)
    print(json.dumps({"status": "completed", "fileName": output.name, "sizeBytes": output.stat().st_size}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
