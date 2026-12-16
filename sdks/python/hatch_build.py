import os
from pathlib import Path

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


class CustomBuildHook(BuildHookInterface):
    def initialize(self, version, build_data):
        directory = os.environ.get("BLORA_BUILD_WHEEL_CLI")
        if not directory:
            return
        tag = os.environ["BLORA_BUILD_WHEEL_TAG"]
        files = Path(directory)
        binary = "blora.exe" if tag.startswith("win_") else "blora"
        for name in (binary, "release.json"):
            source = files / name
            if not source.is_file():
                raise ValueError(f"missing platform wheel asset: {source}")
            build_data["force_include"][str(source)] = f"blora_agent/_cli/{name}"
        build_data["pure_python"] = False
        build_data["tag"] = f"py3-none-{tag}"
