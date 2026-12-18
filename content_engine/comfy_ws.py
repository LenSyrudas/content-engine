from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import ssl
import struct
import urllib.parse
from typing import Any, Callable


class ComfyUIWebSocket:
    """Small dependency-free WebSocket client for ComfyUI execution events."""

    def __init__(self, base_url: str, prompt_id: str, on_event: Callable[[dict[str, Any]], None]) -> None:
        parsed = urllib.parse.urlsplit(base_url)
        if parsed.scheme not in {"http", "https", "ws", "wss"} or not parsed.hostname:
            raise ValueError("A valid ComfyUI URL is required for progress events.")
        self.secure = parsed.scheme in {"https", "wss"}
        self.host = parsed.hostname
        self.port = parsed.port or (443 if self.secure else 80)
        base_path = parsed.path.rstrip("/")
        self.path = f"{base_path}/ws?clientId={urllib.parse.quote(prompt_id)}"
        self.on_event = on_event
        self.socket: socket.socket | None = None
        self.buffer = bytearray()
        self.fragments = bytearray()
        self.fragment_opcode: int | None = None
        self.connected = False

    def connect(self) -> None:
        raw = socket.create_connection((self.host, self.port), timeout=5)
        if self.secure:
            raw = ssl.create_default_context().wrap_socket(raw, server_hostname=self.host)
        self.socket = raw
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        host = self.host if self.port in {80, 443} else f"{self.host}:{self.port}"
        request = (
            f"GET {self.path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\n"
            f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        ).encode("ascii")
        raw.sendall(request)
        response = bytearray()
        while b"\r\n\r\n" not in response:
            chunk = raw.recv(4096)
            if not chunk:
                raise ConnectionError("ComfyUI closed the progress connection during setup.")
            response.extend(chunk)
            if len(response) > 65536:
                raise ConnectionError("ComfyUI returned an invalid progress handshake.")
        header_bytes, remaining = bytes(response).split(b"\r\n\r\n", 1)
        lines = header_bytes.decode("iso-8859-1").split("\r\n")
        if " 101 " not in f"{lines[0]} ":
            raise ConnectionError(f"ComfyUI rejected progress events: {lines[0]}")
        headers = {key.lower(): value.strip() for key, value in (line.split(":", 1) for line in lines[1:] if ":" in line)}
        expected = base64.b64encode(hashlib.sha1(f"{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11".encode("ascii")).digest()).decode("ascii")
        if headers.get("sec-websocket-accept") != expected:
            raise ConnectionError("ComfyUI returned an invalid progress handshake signature.")
        self.buffer.extend(remaining)
        raw.settimeout(0)
        self.connected = True

    def poll(self) -> None:
        """Receive all currently available events without blocking the HTTP fallback."""
        if not self.connected or self.socket is None:
            return
        try:
            while True:
                try:
                    chunk = self.socket.recv(65536)
                    if not chunk:
                        raise ConnectionError("ComfyUI closed the progress connection.")
                    self.buffer.extend(chunk)
                    if len(self.buffer) > 16 * 1024 * 1024:
                        raise ConnectionError("ComfyUI progress buffer exceeded its safety limit.")
                except BlockingIOError:
                    break
                except ssl.SSLWantReadError:
                    break
            while self._read_frame():
                pass
        except (ConnectionError, OSError, ValueError, json.JSONDecodeError):
            self.close()

    def _read_frame(self) -> bool:
        if len(self.buffer) < 2:
            return False
        first, second = self.buffer[0], self.buffer[1]
        final = bool(first & 0x80)
        opcode = first & 0x0F
        masked = bool(second & 0x80)
        length = second & 0x7F
        offset = 2
        if length == 126:
            if len(self.buffer) < 4:
                return False
            length = struct.unpack_from("!H", self.buffer, 2)[0]
            offset = 4
        elif length == 127:
            if len(self.buffer) < 10:
                return False
            length = struct.unpack_from("!Q", self.buffer, 2)[0]
            offset = 10
        mask = b""
        if masked:
            if len(self.buffer) < offset + 4:
                return False
            mask = bytes(self.buffer[offset:offset + 4])
            offset += 4
        end = offset + length
        if len(self.buffer) < end:
            return False
        payload = bytes(self.buffer[offset:end])
        del self.buffer[:end]
        if masked:
            payload = bytes(value ^ mask[index % 4] for index, value in enumerate(payload))
        if opcode == 0x8:
            raise ConnectionError("ComfyUI closed the progress connection.")
        if opcode == 0x9:
            self._send_frame(0xA, payload)
            return True
        if opcode == 0xA:
            return True
        if opcode in {0x1, 0x2}:
            if self.fragment_opcode is not None:
                raise ValueError("Unexpected WebSocket data frame.")
            if not final:
                self.fragment_opcode = opcode
                self.fragments = bytearray(payload)
                return True
            self._handle_message(opcode, payload)
            return True
        if opcode == 0x0:
            if self.fragment_opcode is None:
                raise ValueError("Unexpected WebSocket continuation frame.")
            self.fragments.extend(payload)
            if len(self.fragments) > 16 * 1024 * 1024:
                raise ValueError("ComfyUI progress message exceeded its safety limit.")
            if final:
                original_opcode = self.fragment_opcode
                complete = bytes(self.fragments)
                self.fragment_opcode = None
                self.fragments.clear()
                self._handle_message(original_opcode, complete)
            return True
        return True

    def _handle_message(self, opcode: int, payload: bytes) -> None:
        if opcode != 0x1:
            return  # Binary messages are optional image previews, not execution progress.
        message = json.loads(payload.decode("utf-8"))
        if isinstance(message, dict):
            self.on_event(message)

    def _send_frame(self, opcode: int, payload: bytes) -> None:
        if self.socket is None:
            return
        mask = os.urandom(4)
        length = len(payload)
        header = bytes([0x80 | opcode])
        if length < 126:
            header += bytes([0x80 | length])
        elif length <= 65535:
            header += bytes([0x80 | 126]) + struct.pack("!H", length)
        else:
            header += bytes([0x80 | 127]) + struct.pack("!Q", length)
        masked = bytes(value ^ mask[index % 4] for index, value in enumerate(payload))
        self.socket.sendall(header + mask + masked)

    def close(self) -> None:
        self.connected = False
        if self.socket is not None:
            try:
                self.socket.close()
            except OSError:
                pass
            self.socket = None
