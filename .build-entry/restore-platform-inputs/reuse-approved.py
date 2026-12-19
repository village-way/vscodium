#!/usr/bin/env python3
# zhanlu_change - new file
"""Restore previously signed Office builtins from the approved draft Release."""

import hashlib
from pathlib import Path
import re
import subprocess
import sys
import tempfile

REPOSITORY = "village-way/vscodium"
# GitHub draft 1.7.30, release ID 467352738. IDs and hashes both pin the
# exact reviewed bytes even if an asset is removed and uploaded again.
ASSETS = {
    "darwin-arm64": (
        (825969054, "f67c12fbf5a755cc36c046f70cf6ec0dc724f7e12774162aa56f81dc09660923"),
        (825969063, "d902fe84ad94f2c730d03f83cc701c3dbc1bf67ba87e7c446b1897301c0aeb8d"),
    ),
    "darwin-x64": (
        (825968897, "a5ef5495ae514fdd07945ecb4a14afb9a321725230f5649670bd555b142dad9e"),
        (825968923, "86cd7d4746c0d4d39f14ae3810b0e4ac98f89436ad6e6e4e9486f3a78711f2d7"),
    ),
    "linux-arm64": (
        (825953794, "0c1b48d8e4d4887b171ced2e7e89fa95438382d3f7e5981a9307b82410b30976"),
        (825953790, "25901d3b3e7afac467d82f2edf7d74c7657f4f71ff935c5acf26cc616513e0f2"),
    ),
    "linux-x64": (
        (825953728, "222e2bbbf2ade98bd60a63ed45fc19c2adc7ef47fafab6128f915fc99c1f35b5"),
        (825953725, "4562df96a51a1475fa30754ee88a92a6e6c015f31eb5b71ed06d6402bfaf8f4a"),
    ),
    "win32-arm64": (
        (825994989, "22b7c10dde8ab7a02c994f9bcd68a7634edc4fb12718842a19f4c7fd85a70d49"),
        (825994985, "fa4ab19073f28fff82dee54ebd942163dee5102ffc36e57fa68378b33b20616c"),
    ),
    "win32-x64": (
        (825994873, "79af299e31c6f6424e4ce80d69b5750b29e00c4c015afce5774dfed37970aaf4"),
        (825994879, "704ade8edc56c402c144831db0721cb0deb3876d3e76d7ee3db63e85bdb27476"),
    ),
}
COMPONENT_VERSION = "1.0.1"
MINIMUM_CLIENT_VERSION = (1, 7, 30)


def restore(target: str, version: str, destination: Path) -> None:
    if target not in ASSETS:
        raise ValueError(f"No approved Office inputs for {target}")

    match = re.fullmatch(r"([0-9]+)\.([0-9]+)\.([0-9]+)(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?", version)
    if len(version) > 40 or not match or tuple(map(int, match.groups())) < MINIMUM_CLIENT_VERSION:
        raise ValueError("Approved Office inputs require client version 1.7.30 or later")

    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="office-inputs-", dir=destination.parent) as temporary:
        staged = Path(temporary) / target
        staged.mkdir()
        runtime, ocr = ASSETS[target]
        for component, (asset_id, expected_digest) in (("office-runtime", runtime), ("office-ocr", ocr)):
            asset = staged / f"{component}-{COMPONENT_VERSION}-{target}.zip"
            with asset.open("wb") as output:
                subprocess.run(
                    ["gh", "api", f"repos/{REPOSITORY}/releases/assets/{asset_id}", "--header", "Accept: application/octet-stream"],
                    stdout=output,
                    check=True,
                )
            digest = hashlib.sha256()
            with asset.open("rb") as content:
                for chunk in iter(lambda: content.read(1024 * 1024), b""):
                    digest.update(chunk)
            if digest.hexdigest() != expected_digest:
                raise ValueError(f"Approved Office asset digest does not match: {asset.name}")
        staged.rename(destination)


if __name__ == "__main__":
    target, version, destination = sys.argv[1:]
    try:
        restore(target, version, Path(destination))
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
    print(COMPONENT_VERSION)
