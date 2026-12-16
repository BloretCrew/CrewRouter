import argparse
import json
import os
import platform
import re
import shutil
import struct
import subprocess
import sys
import tomllib
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
TARGETS = {
    "linux-x64": ("Linux", "x86_64", "manylinux_2_39_x86_64"),
    "darwin-x64": ("Darwin", "x86_64", "macosx_10_15_x86_64"),
    "darwin-arm64": ("Darwin", "aarch64", "macosx_11_0_arm64"),
    "win32-x64": ("Windows", "x86_64", "win_amd64"),
}


def validate(binary, target, version):
    system, arch, _ = TARGETS[target]
    if (platform.system(), {"AMD64": "x86_64", "arm64": "aarch64"}.get(platform.machine(), platform.machine())) != (system, arch):
        raise ValueError(f"build and smoke-test {target} on a native runner")
    with binary.open("rb") as stream:
        header = stream.read(64)
        if system == "Linux":
            valid = header[:6] == b"\x7fELF\x02\x01" and header[18:20] == b"\x3e\x00"
        elif system == "Darwin":
            cpu = 0x0100000C if arch == "aarch64" else 0x01000007
            valid = header[:8] == struct.pack("<II", 0xFEEDFACF, cpu)
        else:
            stream.seek(struct.unpack_from("<I", header, 60)[0])
            valid = header[:2] == b"MZ" and stream.read(6) == b"PE\x00\x00\x64\x86"
    if not valid:
        raise ValueError(f"wrong executable architecture for {target}: {binary}")
    if system == "Linux":
        symbols = subprocess.check_output(["objdump", "-T", str(binary)], text=True)
        versions = [tuple(map(int, match)) for match in re.findall(r"\bGLIBC_(\d+)\.(\d+)", symbols)]
        maximum = tuple(map(int, TARGETS[target][2].split("_")[1:3]))
        if not versions or max(versions) > maximum or "GLIBC_PRIVATE" in symbols:
            raise ValueError(f"Linux CLI must target glibc {'.'.join(map(str, maximum))} or older")
        needed = subprocess.check_output(["objdump", "-p", str(binary)], text=True)
        libraries = set(re.findall(r"^\s+NEEDED\s+(\S+)", needed, re.MULTILINE))
        if libraries - {"ld-linux-x86-64.so.2", "libc.so.6", "libgcc_s.so.1", "libm.so.6", "libdl.so.2", "libpthread.so.0", "librt.so.1"}:
            raise ValueError(f"unexpected shared libraries: {sorted(libraries)}")
    if system == "Darwin":
        commands = subprocess.check_output(["otool", "-l", str(binary)], text=True)
        minimum = re.search(r"(?:\bminos |cmd LC_VERSION_MIN_MACOSX\s+cmdsize \d+\s+version )(\d+(?:\.\d+)+)", commands)
        expected = tuple(map(int, TARGETS[target][2].split("_")[1:3]))
        if not minimum or tuple(map(int, minimum[1].split(".")))[:2] > expected:
            raise ValueError(f"CLI exceeds macOS deployment target {expected}")
    reported = subprocess.check_output([str(binary), "--version"], text=True, timeout=10).strip()
    if reported != f"blora {version}":
        raise ValueError(f"expected CLI {version}, got {reported}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("kind", choices=("node", "python"))
    parser.add_argument("target", choices=TARGETS)
    parser.add_argument("binary", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    output = args.output.resolve()
    binary = args.binary.resolve()
    manifest = json.loads((ROOT / "sdks/node/package.json").read_text(encoding="utf-8"))
    version = tomllib.loads((ROOT / "Cargo.toml").read_text(encoding="utf-8"))["workspace"]["package"]["version"]
    python = tomllib.loads((ROOT / "sdks/python/pyproject.toml").read_text(encoding="utf-8"))["project"]["version"]
    expected_python = re.sub(r"-(alpha|beta|rc)\.(\d+)$", lambda match: {"alpha": "a", "beta": "b", "rc": "rc"}[match[1]] + match[2], version)
    name = f"@bloret-crew/blora-agent-cli-{args.target}"
    if version != manifest["version"] or python != expected_python:
        raise ValueError("Rust, npm CLI, Node SDK and Python SDK versions must match")
    if args.kind == "node":
        optional = manifest.get("optionalDependencies", {})
        if optional.get(name) != version:
            raise ValueError(f"Node SDK must depend on {name}@{version}")
    if os.name != "nt" and not os.access(binary, os.X_OK):
        raise ValueError(f"CLI is not executable: {binary}")
    validate(binary, args.target, version)
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    url = manifest["repository"]["url"].removesuffix(".git")
    source = f"{url}/tree/{revision}"
    system, _, tag = TARGETS[args.target]
    filename = "blora.exe" if system == "Windows" else "blora"
    output.mkdir(parents=True, exist_ok=True)
    if args.kind == "node":
        directory = output / "package"
        cli = directory / "bin"
        cli.mkdir(parents=True)
        (directory / "package.json").write_text(json.dumps({
            "name": name, "version": version, "description": "Managed Blora Agent stdio CLI",
            "license": manifest["license"], "repository": manifest["repository"], "homepage": source,
            "os": [args.target.rsplit("-", 1)[0]], "cpu": [args.target.rsplit("-", 1)[1]],
            **({"libc": ["glibc"]} if system == "Linux" else {}),
            "files": ["bin", "LICENSE", "README.md"],
        }), encoding="utf-8")
        shutil.copyfile(ROOT / "COPYING", directory / "LICENSE")
        (directory / "README.md").write_text(f"Corresponding source: {source}\n\nBuild: `cargo build --release --locked -p blora-cli`.\n", encoding="utf-8")
    else:
        cli = output / "wheel-cli"
        cli.mkdir()
        (cli / "release.json").write_text(json.dumps({
            "version": version, "source": source,
        }), encoding="utf-8")
    shutil.copyfile(binary, cli / filename)
    (cli / filename).chmod(0o755)
    if args.kind == "node":
        npm = ["npm.cmd" if os.name == "nt" else "npm"]
        subprocess.run([*npm, "pack", "--ignore-scripts", "--pack-destination", str(output)], cwd=directory, check=True)
    else:
        subprocess.run([sys.executable, "-m", "build", "--wheel", "--outdir", str(output), str(ROOT / "sdks/python")], check=True,
                       env={**os.environ, "BLORA_BUILD_WHEEL_CLI": str(cli), "BLORA_BUILD_WHEEL_TAG": tag})


if __name__ == "__main__":
    main()
