"""Repair isolated stalls within one take, never across an edit."""
from __future__ import annotations

import re
from itertools import islice
import subprocess
import tempfile
from pathlib import Path

import numpy as np


def stalled_frames(gray: np.ndarray) -> list[int]:
    """Locate a short hold surrounded by movement. Preserve both endpoints."""
    if len(gray) < 4:
        return []
    delta = np.abs(np.diff(gray.astype(np.int16), axis=0)).mean(axis=(1, 2))
    repair = []
    for i in range(1, len(delta) - 1):
        before, same, after = delta[i - 1:i + 2]
        if min(before, after) < 0.85 or max(before, after) > 32:
            continue
        if same > min(0.85, 0.22 * min(before, after)):
            continue
        # Share the larger jump across two display times, keeping original order.
        frame = i if before > after else i + 1
        if not repair or frame > repair[-1] + 1:
            repair.append(frame)
    return repair


def _midpoint(cv, flow, grid, first, last):
    """Warp both neighbors halfway. Favor one source around occlusion edges."""
    h, w = first.shape[:2]
    size = (min(w, 720), round(h * min(w, 720) / w))
    a, b = [cv.resize(cv.cvtColor(frame, cv.COLOR_BGR2GRAY), size, interpolation=cv.INTER_AREA)
            for frame in (first, last)]
    warped = []
    for image, left, right in ((first, a, b), (last, b, a)):
        movement = flow.calc(left, right, None)
        movement = cv.resize(movement, (w, h))
        movement *= np.array([w / size[0], h / size[1]], dtype=np.float32) * 0.5
        warped.append(cv.remap(image, grid - movement, None, cv.INTER_LINEAR, borderMode=cv.BORDER_REPLICATE))
    mismatch = cv.cvtColor(cv.absdiff(*warped), cv.COLOR_BGR2GRAY)
    midpoint = cv.addWeighted(warped[0], 0.5, warped[1], 0.5, 0)
    # Do not superimpose two incompatible silhouettes.
    midpoint[mismatch > 32] = warped[0][mismatch > 32]
    return midpoint


def normalize_wan(ffmpeg: str, path: Path, output: Path, dimensions, skip: int, count: int) -> dict:
    # FFmpeg's locator has added the packaged .deps directory to the module path.
    import cv2 as cv
    trim = f"trim=start_frame={skip}:end_frame={skip + count},settb=1/24,setpts=N"
    decode = [ffmpeg, "-v", "error", "-i", str(path), "-an", "-fps_mode", "passthrough"]
    sample = subprocess.run([*decode, "-vf", trim + ",scale=160:90,format=gray",
                             "-f", "rawvideo", "pipe:1"], capture_output=True, check=True)
    gray = np.frombuffer(sample.stdout, dtype=np.uint8).reshape(-1, 90, 160)
    if len(gray) != count:
        raise RuntimeError(f"Wan returned {len(gray)} visible frames; expected {count}.")
    repairs = stalled_frames(gray)
    width, height = dimensions
    resize = f"scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height},setsar=1"
    encode = ["-an", "-c:v", "libx264", "-preset", "fast", "-crf", "16", "-pix_fmt", "yuv420p",
              "-enc_time_base", "1:24", "-fps_mode", "passthrough", "-y", str(output)]
    if not repairs:
        subprocess.run([ffmpeg, "-v", "error", "-i", str(path), "-vf", trim + "," + resize, *encode], check=True)
    else:
        grid = np.stack(np.meshgrid(np.arange(width, dtype=np.float32), np.arange(height, dtype=np.float32)), axis=-1)
        flow = cv.DISOpticalFlow_create(cv.DISOPTICAL_FLOW_PRESET_MEDIUM)
        with tempfile.TemporaryFile() as errors:
            reader = subprocess.Popen([*decode, "-vf", trim + "," + resize, "-pix_fmt", "bgr24", "-f", "rawvideo", "pipe:1"],
                                      stdout=subprocess.PIPE, stderr=errors)
            try:
                writer = subprocess.Popen([ffmpeg, "-v", "error", "-f", "rawvideo", "-pix_fmt", "bgr24",
                                           "-s", f"{width}x{height}", "-framerate", "24", "-i", "pipe:0", *encode],
                                          stdin=subprocess.PIPE, stderr=errors)
                try:
                    previous = current = None
                    for index in range(count):
                        following = np.frombuffer(reader.stdout.read(width * height * 3), dtype=np.uint8).reshape(height, width, 3)
                        if current is not None:
                            frame = _midpoint(cv, flow, grid, previous, following) if index - 1 in repairs else current
                            writer.stdin.write(frame)
                        previous, current = current, following
                    writer.stdin.write(current)
                    writer.stdin.close()
                    if reader.wait() or writer.wait():
                        errors.seek(0)
                        raise RuntimeError(f"Motion mastering failed: {errors.read().decode(errors='replace')[-800:]}")
                finally:
                    if writer.poll() is None:
                        writer.kill()
                        writer.wait()
                    writer.stdin.close()
            finally:
                reader.stdout.close()
                if reader.poll() is None:
                    reader.kill()
                    reader.wait()
    return {"sourceStart": skip, "visibleFrames": count, "fps": 24, "interpolatedFrames": repairs}


def resample_motion(frames, positions):
    """Stream a strictly increasing, fractional source-frame timeline for one take."""
    import cv2 as cv
    source = iter(frames)
    first = next(source)
    height, width = first.shape[:2]
    grid = np.stack(np.meshgrid(np.arange(width, dtype=np.float32), np.arange(height, dtype=np.float32)), axis=-1)
    flow = cv.DISOpticalFlow_create(cv.DISOPTICAL_FLOW_PRESET_MEDIUM)
    flow.setFinestScale(0)
    flow.setVariationalRefinementIterations(5)
    scale = min(1., 960 / width)
    size = (round(width * scale), round(height * scale))

    def gray(frame):
        return cv.cvtColor(cv.resize(frame, size, interpolation=cv.INTER_AREA), cv.COLOR_BGR2GRAY)

    def field(a, b):
        movement = cv.resize(flow.calc(a, b, None), (width, height))
        movement *= np.array([width / size[0], height / size[1]], dtype=np.float32)
        return movement

    def warp(frame, motion, fraction):
        # Invert the forward displacement once for a closer estimate at moving edges.
        approx = grid - fraction * motion
        inverse = cv.remap(motion, approx, None, cv.INTER_LINEAR, borderMode=cv.BORDER_REPLICATE)
        return cv.remap(frame, grid - fraction * inverse, None, cv.INTER_LINEAR, borderMode=cv.BORDER_REFLECT_101)

    left = 0
    right = None
    vectors = None
    last = -1
    for position in positions:
        if not np.isfinite(position) or position < 0 or position <= last:
            raise ValueError("Source positions must be finite, nonnegative and strictly increasing.")
        last = position
        while left + 1 <= position:
            first = right if right is not None else next(source, None)
            if first is None:
                raise ValueError("Motion timeline extends beyond the source.")
            right = vectors = None
            left += 1
        t = float(position - left)
        if t < 1e-7:
            yield first
            continue
        if right is None:
            right = next(source, None)
            if right is None:
                raise ValueError("Motion timeline extends beyond the source.")
        if vectors is None:
            a, b = gray(first), gray(right)
            vectors = field(a, b), field(b, a)
        a = warp(first, vectors[0], t)
        b = warp(right, vectors[1], 1 - t)
        yield cv.addWeighted(a, 1 - t, b, t, 0)


def smooth_playback(ffmpeg, master, dimensions, shots, progress):
    """Convert each continuous run independently. Keep the original audio track."""
    width, height = dimensions
    ends = []
    total = 0
    for shot in shots:
        if total and (shot.reference_asset or not shot.continuity_mode.startswith("previous")):
            ends.append(total)
        total += round(shot.duration * 24)
    ends.append(total)
    output = master.with_name("smooth-master.mp4")
    temporary = output.with_suffix(".rendering.mp4")
    decode = [ffmpeg, "-v", "error", "-i", str(master), "-an", "-pix_fmt", "bgr24",
              "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"]
    encode = [ffmpeg, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{width}x{height}",
              "-framerate", "60", "-i", "pipe:0", "-i", str(master), "-map", "0:v", "-map", "1:a",
              "-c:v", "libx264", "-crf", "16", "-preset", "fast", "-pix_fmt", "yuv420p",
              "-c:a", "copy", "-movflags", "+faststart", str(temporary)]
    with tempfile.TemporaryFile() as log:
        reader = subprocess.Popen(decode, stdout=subprocess.PIPE, stderr=log)
        try:
            def frames():
                for _ in range(total):
                    raw = reader.stdout.read(width * height * 3)
                    if len(raw) != width * height * 3:
                        raise RuntimeError("Unexpected end of the 24 fps master.")
                    yield np.frombuffer(raw, dtype=np.uint8).reshape(height, width, 3)

            source = frames()
            start = written = 0
            with subprocess.Popen(encode, stdin=subprocess.PIPE, stderr=log) as writer:
                for end in ends:
                    count = round(end * 60 / 24) - written
                    segment = islice(source, end - start)
                    if end - start == 1:
                        single = next(segment)
                        images = (single for _ in range(count))
                    else:
                        positions = np.linspace(0, end - start - 1, count)
                        images = resample_motion(segment, positions)
                    for image in images:
                        writer.stdin.write(image)
                        written += 1
                        if written % 120 == 0:
                            progress({"stage": "master", "percent": 97, "message": f"Smooth playback · {written} of {round(total * 2.5)} frames"})
                    start = end
            if reader.wait() or writer.returncode:
                log.seek(0)
                raise RuntimeError(f"Smooth playback encoding failed: {log.read().decode(errors='replace')[-800:]}")
        finally:
            reader.stdout.close()
            if reader.poll() is None:
                reader.kill()
                reader.wait()
    verify_timeline(ffmpeg, temporary, written, 60)
    temporary.replace(output)
    return {"fileName": output.name, "fps": 60, "verifiedFrames": written, "sourceFps": 24, "interpolated": True}


def verify_timeline(ffmpeg: str, path: Path, count: int, fps: int = 24) -> None:
    """Decode presentation timestamps, including the final frame, without fps conversion."""
    with tempfile.TemporaryFile() as log:
        result = subprocess.run([ffmpeg, "-hide_banner", "-nostats", "-i", str(path), "-an",
                                 "-vf", "scale=16:16,settb=1/24000,showinfo=checksum=0",
                                 "-fps_mode", "passthrough", "-f", "null", "-"], stderr=log)
        log.seek(0)
        seen = 0
        for line in log:
            match = re.search(rb"\bn:\s*(\d+)\s+pts:\s*(-?\d+)", line)
            if match:
                if int(match[1]) != seen or int(match[2]) * fps != seen * 24000:
                    raise RuntimeError(f"Unexpected presentation time at frame {seen} of {path.name}.")
                seen += 1
        if result.returncode or seen != count:
            raise RuntimeError(f"{path.name} decoded {seen} frames; expected {count} at {fps} fps.")
