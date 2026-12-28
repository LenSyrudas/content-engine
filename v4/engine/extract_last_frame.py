"""Extract the final decoded frame of a video as PNG using the engine runtime's PyAV and Pillow.

Usage: <engine python> extract_last_frame.py <video> <output.png>

This is the fallback used when no FFmpeg executable is available on the machine (the bundled
engine runtime always ships PyAV, so shot continuity works on a clean Windows install).
"""
import sys

import av
from PIL import Image


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: extract_last_frame.py <video> <output.png>", file=sys.stderr)
        return 2
    video_path, output_path = sys.argv[1], sys.argv[2]
    with av.open(video_path) as container:
        stream = container.streams.video[0]
        stream.thread_type = "AUTO"
        last = None
        for frame in container.decode(stream):
            last = frame
    if last is None:
        print(f"No video frames decoded from {video_path}", file=sys.stderr)
        return 1
    image = last.to_image()
    if not isinstance(image, Image.Image):
        image = Image.fromarray(image)
    image.save(output_path, format="PNG")
    return 0


if __name__ == "__main__":
    sys.exit(main())
