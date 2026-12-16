#!/usr/bin/env python3
"""Verify selected Blora Design vendor files against npm tarballs without extraction."""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import sys
import tarfile
from pathlib import Path, PurePosixPath
from typing import Any


def fail(message: str) -> None:
    raise SystemExit(f"vendor verification failed: {message}")


def read_member(archive: tarfile.TarFile, name: str) -> bytes:
    try:
        member = archive.getmember(name)
    except KeyError:
        fail(f"{archive.name}: missing {name}")
    if not member.isfile():
        fail(f"{archive.name}: {name} is not a regular file")
    stream = archive.extractfile(member)
    if stream is None:
        fail(f"{archive.name}: cannot read {name}")
    with stream:
        return stream.read()


def verify_package(
    key: str,
    spec: dict[str, Any],
    archive_path: Path,
    vendor_root: Path,
    expected_license_hash: str,
) -> None:
    try:
        with tarfile.open(archive_path, mode="r:gz") as archive:
            metadata = json.loads(read_member(archive, "package/package.json"))
            if metadata.get("name") != spec["name"]:
                fail(f"{key}: expected package {spec['name']}, got {metadata.get('name')!r}")
            if metadata.get("version") != spec["version"]:
                fail(f"{key}: expected version {spec['version']}, got {metadata.get('version')!r}")
            if metadata.get("license") != "Apache-2.0":
                fail(f"{key}: expected Apache-2.0 license, got {metadata.get('license')!r}")

            integrity = spec["integrity"]
            algorithm, expected_digest = integrity.split("-", 1)
            digest = hashlib.new(algorithm)
            with archive_path.open("rb") as package_file:
                for chunk in iter(lambda: package_file.read(1024 * 1024), b""):
                    digest.update(chunk)
            actual_integrity = f"{algorithm}-{base64.b64encode(digest.digest()).decode('ascii')}"
            if actual_integrity != integrity:
                fail(f"{key}: archive SRI mismatch; expected {integrity}, got {actual_integrity}")

            license_bytes = read_member(archive, "package/LICENSE")
            license_hash = hashlib.sha256(license_bytes).hexdigest()
            if license_hash != expected_license_hash:
                fail(f"{key}: LICENSE SHA-256 mismatch; got {license_hash}")

            assets = spec.get("assets")
            if assets is None:
                assets = [
                    member.name.removeprefix("package/dist/")
                    for member in archive.getmembers()
                    if member.isfile()
                    and member.name.startswith("package/dist/")
                    and PurePosixPath(member.name).suffix in {".css", ".js"}
                    and (vendor_root / member.name.removeprefix("package/dist/")).is_file()
                ]
                expected_count = spec.get("selected_asset_count")
                if expected_count is not None and len(assets) != expected_count:
                    fail(f"{key}: expected {expected_count} selected assets, found {len(assets)}")

            checked = 0
            for relative_path in assets:
                vendor_path = vendor_root / relative_path
                if not vendor_path.is_file():
                    fail(f"{key}: vendor file missing: {relative_path}")
                package_path = f"package/dist/{relative_path}"
                expected = read_member(archive, package_path)
                actual = vendor_path.read_bytes()
                if actual != expected:
                    fail(f"{key}: byte mismatch: {relative_path}")
                checked += 1
            print(f"{key}: verified {checked} selected assets, {metadata['name']}@{metadata['version']}, Apache-2.0")
    except (OSError, tarfile.TarError, json.JSONDecodeError, ValueError) as error:
        fail(f"{key}: {error}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--core", required=True, type=Path, help="official core npm .tgz archive")
    parser.add_argument("--layout", required=True, type=Path, help="official layout add-on .tgz archive")
    parser.add_argument("--markdown", required=True, type=Path, help="official markdown add-on .tgz archive")
    parser.add_argument("--theming", required=True, type=Path, help="official theming add-on .tgz archive")
    parser.add_argument(
        "--vendor-root",
        type=Path,
        default=Path(__file__).resolve().parents[1] / "web/vendor/design",
    )
    args = parser.parse_args()

    lock_path = args.vendor_root / "vendor-lock.json"
    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    if lock.get("schema_version") != 1 or lock.get("license") != "Apache-2.0":
        fail(f"unsupported lockfile schema or license: {lock_path}")
    archives = {
        "core": args.core,
        "layout": args.layout,
        "markdown": args.markdown,
        "theming": args.theming,
    }
    for key, archive_path in archives.items():
        verify_package(
            key,
            lock["packages"][key],
            archive_path,
            args.vendor_root,
            lock["license_sha256"],
        )
    print("all locked vendor packages verified; no files were changed")


if __name__ == "__main__":
    main()
