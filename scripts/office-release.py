#!/usr/bin/env python3
# zhanlu_change - new file
"""Transfer Office artifacts without checking out or executing the component source."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import zipfile

TARGETS = ("darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64", "linux-x64", "linux-arm64")
COMPONENTS = ("office-runtime", "office-ocr", "office-converter")
VERSION = r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"


def digest(stream):
    return hashlib.file_digest(stream, "sha256").hexdigest()


def file_hash(path):
    if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size < 2 * 1024**3:
        raise ValueError(f"Invalid Office artifact: {path.name}")
    with path.open("rb") as stream:
        return digest(stream)


class Draft:
    def __init__(self):
        self.repo = os.environ["ASSETS_REPOSITORY"]
        self.release = os.environ["RELEASE_VERSION"]
        self.profile = os.environ.get("ZHANLU_DELIVERY_PROFILE") or "default"
        self.tag = ("guoshu-" if self.profile == "guoshu" else "") + self.release
        self.version = os.environ.get("ZL_OFFICE_COMPONENT_VERSION", "")
        self.source = {"sourceSha": os.environ["SOURCE_COMMIT"], "workflowSha": os.environ["GITHUB_SHA"]}
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", self.repo) or not all(
            re.fullmatch("[a-f0-9]{40}", sha) for sha in self.source.values()
        ):
            raise ValueError("Invalid Office repository or commit")
        release = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?", self.release)
        if not release or len(self.release) > 40 or self.version and not re.fullmatch(VERSION, self.version):
            raise ValueError("Invalid release or component version")
        self.minimum = ".".join(str(int(part)) for part in release.groups())

    def gh(self, command, *args):
        return subprocess.check_output(["gh", "release", command, self.tag, "--repo", self.repo, *args])

    def assets(self):
        reply = json.loads(self.gh("view", "--json", "tagName,isDraft,assets"))
        if reply["tagName"] != self.tag or reply["isDraft"] is not True:
            raise ValueError("Office publication requires the existing matching draft")
        assets = {item["name"]: item for item in reply["assets"]}
        if "zhanlu-delivery.json" not in assets:
            if self.version or os.environ.get("GITHUB_REF", "").startswith("refs/tags/build-request-"):
                raise ValueError("A pinned Office release requires draft delivery metadata")
            return assets  # Older direct builds did not attach metadata.
        metadata = json.loads(self.gh("download", "--pattern", "zhanlu-delivery.json", "--output", "-"))
        expected = {"sourceCommit": self.source["sourceSha"], "releaseVersion": self.release,
                    "assetsRepository": self.repo, "deliveryProfile": self.profile,
                    "officeComponentVersion": self.version}
        if any(metadata.get(key, "") != value for key, value in expected.items()):
            raise ValueError("Office inputs differ from the pinned draft Release")
        return assets

    def verify_component(self, asset, target):
        with zipfile.ZipFile(asset) as archive:
            entries = archive.infolist()
            if len(entries) != 3 or any(item.compress_type != zipfile.ZIP_STORED or item.is_dir() or
                                        item.file_size <= 0 for item in entries):
                raise ValueError("Unexpected component ZIP members")
            manifest, = [item for item in entries if item.filename.endswith("/manifest.json")]
            if manifest.file_size > 4 * 1024**2:
                raise ValueError("Oversized component manifest")
            data = json.loads(archive.read(manifest))
            component, version = data["id"], data["version"]
            suffix = "-office.1." + ".".join("r" + part for part in self.release.split("."))
            if (component not in COMPONENTS or data["target"] != target or data["source"] != self.source or
                    data["minimumClientVersion"] != self.minimum or data["schemaVersion"] != 1 or "signature" in data or
                    asset.name != f"{component}-{version}-{target}.zip" or
                    (version != self.version if self.version else not re.fullmatch(VERSION + re.escape(suffix), version))):
                raise ValueError("Unexpected component identity or provenance")
            root = f"components/{component}/{version}/{target}/"
            if {entry.filename for entry in entries} != {root + name for name in ("manifest.json", "validation.json", "component.tar.gz")}:
                raise ValueError("Unexpected Office asset layout")
            validation = archive.getinfo(root + "validation.json")
            if validation.file_size > 4 * 1024**2:
                raise ValueError("Oversized validation record")
            evidence = json.loads(archive.read(validation))
            if (evidence["nativeStartup"] is not True or evidence["workingTree"] is not False or
                    evidence["target"] != target or evidence["source"] != self.source):
                raise ValueError("Invalid Office native validation")
            tar = archive.getinfo(root + "component.tar.gz")
            with archive.open(tar) as stream:
                if data["archive"] != {"url": "/download/file/" + tar.filename, "size": tar.file_size, "sha256": digest(stream)}:
                    raise ValueError("Office archive mismatch")
            return component

    def download(self, directory):
        if not self.version:
            raise ValueError("An Office plugin needs an explicit version")
        names = [f"{component}-{self.version}-{target}.zip" for component in COMPONENTS for target in TARGETS]
        deadline = time.monotonic() + 2700
        while True:
            assets = self.assets()
            if all(assets.get(name, {}).get("state") == "uploaded" for name in names):
                break
            if time.monotonic() >= deadline:
                raise ValueError("Missing Office component assets")
            time.sleep(30)
        directory.mkdir()
        for name in names:
            path = directory / name
            self.gh("download", "--pattern", name, "--output", str(path))
            if assets[name].get("digest") != "sha256:" + file_hash(path):
                raise ValueError(f"Draft component digest mismatch: {name}")

    def publish(self, directory, target):
        paths = list(directory.iterdir())
        hashes = {path.name: "sha256:" + file_hash(path) for path in paths}
        if target == "plugin":
            name = f"zhanlu-office-{self.version}.zip"
            if not self.version or set(hashes) != {name, name + ".sha256"}:
                raise ValueError("Unexpected Office plugin assets")
            sidecar = directory / (name + ".sha256")
            if sidecar.stat().st_size > 128 or "sha256:" + sidecar.read_text().strip() != hashes[name]:
                raise ValueError("Office plugin checksum mismatch")
            with zipfile.ZipFile(directory / name) as archive:
                manifest = archive.getinfo(".zhanlu-plugin/plugin.json")
                if manifest.file_size > 4 * 1024**2:
                    raise ValueError("Oversized Office plugin manifest")
                data = json.loads(archive.read(manifest))
                if (data["name"] != "zhanlu-office" or data["version"] != self.version or
                        data["minimumClientVersion"] != self.minimum or set(data["supportedTargets"]) != set(TARGETS)):
                    raise ValueError("Invalid Office plugin identity")
        elif (target not in TARGETS or len(paths) != len(COMPONENTS) or
              {self.verify_component(path, target) for path in paths} != set(COMPONENTS)):
            raise ValueError("Expected exactly three Office components per target")

        assets = self.assets()
        missing = []
        for path in paths:
            item = assets.get(path.name)
            if item is None:
                missing.append(str(path))
            elif item.get("state") != "uploaded" or item.get("digest") != hashes[path.name]:
                raise ValueError(f"Refusing to replace a different Office asset: {path.name}")
        if missing:
            self.gh("upload", *missing)
            assets = self.assets()
            for name, expected in hashes.items():
                if assets.get(name, {}).get("state") != "uploaded" or assets[name].get("digest") != expected:
                    raise ValueError(f"GitHub did not confirm Office asset: {name}")


if __name__ == "__main__":
    draft = Draft()
    if sys.argv[1] == "download":
        draft.download(Path(sys.argv[2]))
    elif sys.argv[1] == "publish":
        draft.publish(Path(sys.argv[2]), sys.argv[3])
    else:
        sys.exit("Expected download or publish")
