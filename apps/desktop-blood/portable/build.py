"""Package the native Windows or Linux desktop client without starting it."""

import hashlib
import os
from pathlib import Path
import platform
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
from urllib.request import urlopen
from zipfile import ZipFile


HERE = Path(__file__).resolve().parent
APP = HERE.parent
OUT = APP / "out"
WIN = sys.platform == "win32"
TARGET = "windows-x64" if WIN else "linux-x64"
BLOOD = "0.0.22"
SDK = {
    "linux-x64": ("linux-x86_64.tar.gz", "f2189452575967f00d754e8a9c67dc6a915f9d8e8110b65514dcf52547e20b7b"),
    "windows-x64": ("windows-x86_64.zip", "52292dd17861f8f33edab7b8f395e52487d184c5da01c6e2392d2cb2132cfbff"),
}


def fetch(url, digest):
    cache = OUT / "downloads"
    cache.mkdir(exist_ok=True)
    path = cache / url.rsplit("/", 1)[1]
    if path.is_file():
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() == digest:
                return path
    print(f"Fetching {path.name}", flush=True)
    with tempfile.TemporaryDirectory(dir=cache) as tmp:
        part = Path(tmp) / path.name
        with urlopen(url, timeout=120) as response, part.open("wb") as dest:
            shutil.copyfileobj(response, dest)
        with part.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise SystemExit(f"Checksum mismatch for {path.name}")
        part.replace(path)
    return path


def install_sdk(stage, licenses):
    suffix, digest = SDK[TARGET]
    archive = fetch(
        f"https://github.com/anomalyco/blood/releases/download/v{BLOOD}/blood-{BLOOD}-{suffix}",
        digest,
    )
    root = stage / "sdk"
    if WIN:
        with ZipFile(archive) as sdk:
            sdk.extractall(root)
        compiler, = root.glob("**/bin/blood.exe")
    else:
        with tarfile.open(archive) as sdk:
            sdk.extractall(root, filter="data")
        compiler = root / "blood"
    for name in ["LICENSE", "THIRD-PARTY-NOTICES.md", "UNICODE-LICENSE.txt"]:
        for path in (root / name, compiler.parent.parent / name, compiler.parent / name):
            if path.is_file():
                shutil.copyfile(path, licenses / ("Blood-" + name))
                break
    return compiler


def linux_renderer(stage, package, licenses):
    # Blood UI accepts a headless build if desktop headers are absent. Require
    # those headers here and use a relocatable loader path for the pinned GPU library.
    subprocess.run(["pkg-config", "--print-errors", "--exists", "wayland-client", "xcb",
                    "xcb-randr", "xkbcommon", "freetype2", "harfbuzz", "fontconfig"], check=True)
    archive = fetch(
        "https://github.com/gfx-rs/wgpu-native/releases/download/v29.0.1.1/wgpu-linux-x86_64-release.zip",
        "95a4d90c071005a98d03eab348beaa6b07e16eb00d1dcdb9f8348f75eb97ec5a",
    )
    renderer = stage / "renderer"
    with ZipFile(archive) as sdk:
        for member in ["include/webgpu/webgpu.h", "include/webgpu/wgpu.h", "lib/libwgpu_native.so"]:
            sdk.extract(member, renderer)
    shutil.copyfile(renderer / "lib/libwgpu_native.so", package / "libwgpu_native.so")
    license_file = fetch(
        "https://raw.githubusercontent.com/gfx-rs/wgpu-native/6aed50955d934ac36049ba8d002034841633ae02/LICENSE.MIT",
        "c7fea58d1cfe49634cd92e54fc10a9d871f4b275321a4cd8c09e449122caaeb4",
    )
    shutil.copyfile(license_file, licenses / "wgpu-native-MIT")
    clang = shutil.which(os.environ.get("BLOOD_CC", "clang"))
    if not clang:
        raise SystemExit("Install Clang 19 or newer and set BLOOD_CC to its path.")
    args = [clang, "-Qunused-arguments", "-DUI_LINUX_HAS_WGPU=1",
            f"-I{renderer}/include", f"-L{renderer}/lib", "-Wl,-rpath,$ORIGIN"]
    wrapper = stage / "wgpu-cc"
    wrapper.write_text('#!/bin/sh\nexec ' + shlex.join(args) + ' "$@"\n', encoding="utf-8")
    wrapper.chmod(0o755)
    return str(wrapper)


def package_host(stage):
    # The child uses binary stdin and stdout, even on Windows where CreateProcess
    # suppresses the console window. PyInstaller's GUI mode would remove both.
    args = [sys.executable, "-m", "PyInstaller", "--noconfirm", "--console", "--onedir",
            "--noupx", "--name", "loom-host", "--paths", str(HERE),
            "--distpath", str(stage / "dist"), "--specpath", str(stage),
            "--workpath", str(stage / "work"), "--hidden-import", "tkinter",
            "--hidden-import", "keyring.backends.Windows" if WIN else "keyring.backends.SecretService",
            "--recursive-copy-metadata", "keyring", "--copy-metadata", "Pillow"]
    for module in sorted(HERE.glob("*.py")):
        if not module.stem.startswith("test_") and module.stem not in {"build", "host", "__init__"}:
            args.extend(["--hidden-import", module.stem])
    subprocess.run([*args, str(HERE / "host.py")], cwd=APP, check=True)
    package = stage / f"LoomTV-Blood-{TARGET}"
    (stage / "dist/loom-host").rename(package)
    return package


def main():
    if (not WIN and sys.platform != "linux") or platform.machine().lower() not in {"amd64", "x86_64"}:
        raise SystemExit("Run this build on x64 Windows or x64 Linux.")
    if sys.version_info < (3, 12):
        raise SystemExit("Use Python 3.12 or newer.")
    OUT.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=OUT, prefix="portable-") as tmp:
        stage = Path(tmp)
        package = package_host(stage)
        licenses = package / "licenses"
        licenses.mkdir(exist_ok=True)
        compiler = install_sdk(stage, licenses)
        env = os.environ.copy()
        if not WIN:
            env["BLOOD_CC"] = linux_renderer(stage, package, licenses)
        binary = package / ("LoomTV.exe" if WIN else "LoomTV")
        subprocess.run([compiler, "pkg", "fetch"], cwd=APP, env=env, check=True)
        subprocess.run([compiler, "build", "loom.main", "--opt", "1", "-o", binary],
                       cwd=APP, env=env, check=True)
        (package / "Contents/Resources/Server").mkdir(parents=True, exist_ok=True)
        subprocess.run(["node", "scripts/server-package.mjs", "--portable", package], cwd=APP, check=True)
        subprocess.run(["node", "scripts/detection-package.mjs", package], cwd=APP, check=True)
        subprocess.run(["node", "scripts/workers-package.mjs", package], cwd=APP, check=True)
        shutil.copyfile(HERE / "README.md", package / "README.md")
        output = Path(shutil.make_archive(str(stage / package.name), "zip" if WIN else "gztar",
                                          root_dir=stage, base_dir=package.name))
        result = output.replace(OUT / output.name)
        print(f"Built {result}")


if __name__ == "__main__":
    main()
