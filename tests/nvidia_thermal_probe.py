from __future__ import annotations

import ctypes
from ctypes import wintypes
import json


NVAPI_OK = 0
NVAPI_MAX_PHYSICAL_GPUS = 64
NVAPI_MAX_THERMAL_SENSORS_PER_GPU = 3
NVAPI_INITIALIZE = 0x0150E828
NVAPI_UNLOAD = 0xD22BDD7E
NVAPI_ENUM_PHYSICAL_GPUS = 0xE5AC921F
NVAPI_GPU_GET_FULL_NAME = 0xCEEE8E9F
NVAPI_GPU_GET_THERMAL_SETTINGS = 0xE3640A56


class NV_GPU_THERMAL_SENSOR(ctypes.Structure):
    _fields_ = [
        ("controller", ctypes.c_int),
        ("defaultMinTemp", ctypes.c_int),
        ("defaultMaxTemp", ctypes.c_int),
        ("currentTemp", wintypes.UINT),
        ("target", ctypes.c_int),
    ]


class NV_GPU_THERMAL_SETTINGS(ctypes.Structure):
    _fields_ = [
        ("version", wintypes.UINT),
        ("count", wintypes.UINT),
        ("sensor", NV_GPU_THERMAL_SENSOR * NVAPI_MAX_THERMAL_SENSORS_PER_GPU),
    ]


def probe() -> dict:
    try:
        nvapi = ctypes.WinDLL("nvapi64.dll")
    except OSError as error:
        return {"available": False, "source": "NVIDIA NVAPI", "error": str(error)}
    query_interface = nvapi.nvapi_QueryInterface
    query_interface.argtypes = [wintypes.UINT]
    query_interface.restype = ctypes.c_void_p

    def interface(identifier: int, signature):
        address = query_interface(identifier)
        if not address:
            raise RuntimeError(f"NVAPI interface 0x{identifier:08X} is unavailable.")
        return signature(address)

    initialize = None
    unload = None
    initialized = False
    try:
        initialize = interface(NVAPI_INITIALIZE, ctypes.WINFUNCTYPE(ctypes.c_int))
        unload = interface(NVAPI_UNLOAD, ctypes.WINFUNCTYPE(ctypes.c_int))
        enum_gpus = interface(
            NVAPI_ENUM_PHYSICAL_GPUS,
            ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wintypes.UINT)),
        )
        get_name = interface(
            NVAPI_GPU_GET_FULL_NAME,
            ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.POINTER(ctypes.c_char)),
        )
        get_thermal = interface(
            NVAPI_GPU_GET_THERMAL_SETTINGS,
            ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, wintypes.UINT, ctypes.POINTER(NV_GPU_THERMAL_SETTINGS)),
        )
        status = initialize()
        if status != NVAPI_OK:
            return {"available": False, "source": "NVIDIA NVAPI", "error": f"NvAPI_Initialize returned {status}."}
        initialized = True
        handles = (ctypes.c_void_p * NVAPI_MAX_PHYSICAL_GPUS)()
        count = wintypes.UINT()
        status = enum_gpus(handles, ctypes.byref(count))
        if status != NVAPI_OK:
            return {"available": False, "source": "NVIDIA NVAPI", "error": f"NvAPI_EnumPhysicalGPUs returned {status}."}
        adapters = []
        for handle in handles[:count.value]:
            name_buffer = ctypes.create_string_buffer(64)
            name_status = get_name(handle, name_buffer)
            settings = NV_GPU_THERMAL_SETTINGS()
            settings.version = ctypes.sizeof(settings) | (2 << 16)
            thermal_status = get_thermal(handle, 0, ctypes.byref(settings))
            sensors = []
            if thermal_status == NVAPI_OK:
                for index in range(min(settings.count, NVAPI_MAX_THERMAL_SENSORS_PER_GPU)):
                    sensor = settings.sensor[index]
                    sensors.append({
                        "controller": sensor.controller,
                        "temperatureCelsius": sensor.currentTemp,
                        "defaultMinimumCelsius": sensor.defaultMinTemp,
                        "defaultMaximumCelsius": sensor.defaultMaxTemp,
                        "target": sensor.target,
                    })
            adapters.append({
                "name": name_buffer.value.decode("ascii", errors="replace") if name_status == NVAPI_OK else None,
                "nameStatus": name_status,
                "thermalStatus": thermal_status,
                "sensors": sensors,
            })
        available = any(adapter["sensors"] for adapter in adapters)
        return {
            "available": available,
            "source": "NVIDIA NVAPI",
            "adapters": adapters,
            "temperatureCelsius": max(
                (sensor["temperatureCelsius"] for adapter in adapters for sensor in adapter["sensors"]),
                default=None,
            ),
            "error": None if available else "NVAPI found no readable GPU thermal sensors.",
        }
    except Exception as error:
        return {"available": False, "source": "NVIDIA NVAPI", "error": f"{type(error).__name__}: {error}"}
    finally:
        if initialized and unload is not None:
            unload()


if __name__ == "__main__":
    print(json.dumps(probe(), indent=2))
