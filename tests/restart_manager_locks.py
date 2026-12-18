from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import json
from pathlib import Path


ERROR_MORE_DATA = 234
RM_APP_TYPE = wintypes.DWORD


class RM_UNIQUE_PROCESS(ctypes.Structure):
    _fields_ = [("dwProcessId", wintypes.DWORD), ("ProcessStartTime", wintypes.FILETIME)]


class RM_PROCESS_INFO(ctypes.Structure):
    _fields_ = [
        ("Process", RM_UNIQUE_PROCESS),
        ("strAppName", wintypes.WCHAR * 256),
        ("strServiceShortName", wintypes.WCHAR * 64),
        ("ApplicationType", RM_APP_TYPE),
        ("AppStatus", wintypes.ULONG),
        ("TSSessionId", wintypes.DWORD),
        ("bRestartable", wintypes.BOOL),
    ]


def processes_locking(paths: list[Path]) -> list[dict]:
    manager = ctypes.WinDLL("rstrtmgr")
    manager.RmStartSession.argtypes = [ctypes.POINTER(wintypes.DWORD), wintypes.DWORD, wintypes.LPCWSTR]
    manager.RmStartSession.restype = wintypes.DWORD
    manager.RmRegisterResources.argtypes = [
        wintypes.DWORD, wintypes.UINT, ctypes.POINTER(wintypes.LPCWSTR),
        wintypes.UINT, ctypes.POINTER(RM_UNIQUE_PROCESS), wintypes.UINT, wintypes.LPVOID,
    ]
    manager.RmRegisterResources.restype = wintypes.DWORD
    manager.RmGetList.argtypes = [
        wintypes.DWORD, ctypes.POINTER(wintypes.UINT), ctypes.POINTER(wintypes.UINT),
        ctypes.POINTER(RM_PROCESS_INFO), ctypes.POINTER(wintypes.DWORD),
    ]
    manager.RmGetList.restype = wintypes.DWORD
    manager.RmEndSession.argtypes = [wintypes.DWORD]
    manager.RmEndSession.restype = wintypes.DWORD
    session = wintypes.DWORD()
    key = ctypes.create_unicode_buffer("ContentEngineLockProbe", 33)
    result = manager.RmStartSession(ctypes.byref(session), 0, key)
    if result:
        raise OSError(result, "RmStartSession failed")
    try:
        filenames = (wintypes.LPCWSTR * len(paths))(*(str(path.resolve()) for path in paths))
        result = manager.RmRegisterResources(session, len(paths), filenames, 0, None, 0, None)
        if result:
            raise OSError(result, "RmRegisterResources failed")
        needed = wintypes.UINT()
        count = wintypes.UINT()
        reasons = wintypes.DWORD()
        result = manager.RmGetList(session, ctypes.byref(needed), ctypes.byref(count), None, ctypes.byref(reasons))
        if result not in {0, ERROR_MORE_DATA}:
            raise OSError(result, "RmGetList failed")
        records = (RM_PROCESS_INFO * needed.value)()
        count.value = needed.value
        result = manager.RmGetList(session, ctypes.byref(needed), ctypes.byref(count), records, ctypes.byref(reasons))
        if result:
            raise OSError(result, "RmGetList details failed")
        return [{
            "pid": record.Process.dwProcessId,
            "application": record.strAppName,
            "service": record.strServiceShortName,
            "applicationType": record.ApplicationType,
            "restartable": bool(record.bRestartable),
        } for record in records[:count.value]]
    finally:
        manager.RmEndSession(session)


def main() -> None:
    parser = argparse.ArgumentParser(description="Identify processes holding Windows file handles through Restart Manager.")
    parser.add_argument("paths", nargs="+")
    args = parser.parse_args()
    print(json.dumps(processes_locking([Path(path) for path in args.paths]), indent=2))


if __name__ == "__main__":
    main()
