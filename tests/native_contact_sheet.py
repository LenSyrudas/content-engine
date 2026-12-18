import json
from pathlib import Path
import subprocess
import sys

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from content_engine.ffmpeg import FFmpeg

DIAGNOSTICS = ROOT / "diagnostics" / "quality-upgrade"
ffmpeg = FFmpeg(ROOT).binary
font = ImageFont.load_default(size=18)
small = ImageFont.load_default(size=14)
panel_width, image_height, label_height = 512, 342, 72
sheet = Image.new("RGB", (panel_width * 3, (image_height + label_height) * 2 + 54), "#10131d")
draw = ImageDraw.Draw(sheet)
draw.text((18, 15), "Native LTX 13B camera / continuity acceptance — first, middle, and final frames", fill="#f4f0e8", font=font)
records = []

for shot in (1, 2):
    source = DIAGNOSTICS / f"production-13b-shot-{shot:02d}.mp4"
    for column, (label, seconds) in enumerate((("first", 0), ("middle", 0.5), ("final", 0.96))):
        target = DIAGNOSTICS / f"production-13b-shot-{shot:02d}-{label}.jpg"
        result = subprocess.run([
            ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-ss", str(seconds), "-i", str(source),
            "-frames:v", "1", "-vf", "scale=512:342:force_original_aspect_ratio=decrease,pad=512:342:(ow-iw)/2:(oh-ih)/2:black", "-q:v", "2", str(target),
        ], capture_output=True, text=True)
        if result.returncode or not target.exists():
            raise RuntimeError(result.stderr)
        image = Image.open(target).convert("RGB")
        x = column * panel_width
        y = 54 + (shot - 1) * (image_height + label_height)
        sheet.paste(image, (x, y))
        draw.text((x + 10, y + image_height + 8), f"Shot {shot} — {label} — {seconds:.2f}s", fill="#d8a85c", font=font)
        records.append({"shot": shot, "position": label, "seconds": seconds, "path": str(target)})

sheet.save(DIAGNOSTICS / "production-13b-contact-sheet.jpg", quality=91, optimize=True)
(DIAGNOSTICS / "production-13b-contact-sheet.json").write_text(json.dumps(records, indent=2), encoding="utf-8")
print(DIAGNOSTICS / "production-13b-contact-sheet.jpg")
