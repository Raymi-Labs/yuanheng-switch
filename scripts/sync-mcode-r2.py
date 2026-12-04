#!/usr/bin/env python3
"""Verify Mcode build receipts, publish the GitHub backup, then deliver public R2 downloads."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

spec = importlib.util.spec_from_file_location("desktop_delivery", Path(__file__).with_name("sync-desktop-r2.py"))
core = importlib.util.module_from_spec(spec)
spec.loader.exec_module(core)
require = core.require
MCODE_MAX_BYTES = 512 * 1024 * 1024
PUBLIC = "https://download.meta-api.vip"
BACKUP = f"https://github.com/{core.REPOSITORY}/releases/download"
NO_CACHE = "no-cache, no-store, must-revalidate"
TARGETS = {"macos-arm64": "arm64.dmg", "macos-x64": "x64.dmg", "windows-x64": "x64.exe"}


def filename(version, target):
    return f"Mcode-{version}-{TARGETS[target]}"


def file_info(path):
    require(path.is_file() and not path.is_symlink() and 0 < path.stat().st_size <= MCODE_MAX_BYTES,
            "Missing or oversized file: " + path.name)
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return dict(name=path.name, size=path.stat().st_size, digest="sha256:" + digest.hexdigest())


def receipt(version, target, commit, asset):
    return dict(package_id=target, version=version, mcode_commit=commit, filename=asset["name"],
                size=asset["size"], sha256=asset["digest"][7:])


def checksum(asset):
    return f'{asset["digest"][7:]}  {asset["name"]}\n'.encode()


def collect(directory, version, commit):
    require(re.fullmatch("[0-9a-f]{40}", commit), "Invalid Mcode commit")
    files = {}
    for target in TARGETS:
        folder = directory / ("mcode-" + target)
        path = folder / filename(version, target)
        asset = file_info(path)
        require(json.loads((folder / "receipt.json").read_text()) == receipt(version, target, commit, asset),
                "Build receipt mismatch: " + target)
        side = path.with_name(path.name + ".sha256")
        require(side.stat().st_size < 256 and side.read_bytes() == checksum(asset), "Checksum mismatch")
        files[path.name] = (path, asset)
        files[side.name] = (side, file_info(side))
    return files


def publish(directory, version, commit):
    files = collect(directory, version, commit)
    tag = "mcode-v" + version

    def gh(*args):
        return core.run(["gh", *args], 900)

    # gh release view can also resolve a draft owned by this workflow.
    view = subprocess.run(["gh", "release", "view", tag, "--repo", core.REPOSITORY,
                           "--json", "databaseId", "--jq", ".databaseId"], capture_output=True)
    if view.returncode:
        require(b"release not found" in view.stderr.lower(), "Could not inspect GitHub Release")
        gh("release", "create", tag, "--repo", core.REPOSITORY, "--target", os.environ["GITHUB_SHA"],
           "--draft", "--latest=false", "--title", f"Mcode {version}",
           "--notes", f"Mcode {version} 独立安装包，支持 macOS 与 Windows。\n\nMcode 源码提交：{commit}")
        release_id = gh("release", "view", tag, "--repo", core.REPOSITORY, "--json", "databaseId",
                        "--jq", ".databaseId").decode().strip()
    else:
        release_id = view.stdout.decode().strip()
    endpoint = f"repos/{core.REPOSITORY}/releases/{release_id}"
    release = json.loads(gh("api", endpoint))
    for asset in release["assets"]:
        name = asset["name"]
        require(name in files and all(asset.get(k) == v for k, v in files[name][1].items()),
                "Refusing to replace a different GitHub asset: " + name)
    missing = files.keys() - {a["name"] for a in release["assets"]}
    if missing:
        require(release["draft"], "Published backup is incomplete")
        gh("release", "upload", tag, "--repo", core.REPOSITORY, *(str(files[n][0]) for n in sorted(missing)))
    assets = validate_release(json.loads(gh("api", endpoint)), version, draft=release["draft"])
    require(all(all(assets[n][k] == v for k, v in info.items()) for n, (_, info) in files.items()),
            "GitHub uploaded bytes differ from receipts")
    if release["draft"]:
        gh("release", "edit", tag, "--repo", core.REPOSITORY, "--draft=false", "--latest=false")


def validate_release(release, version, draft=False):
    require(release.get("tag_name") == "mcode-v" + version and release.get("draft") is draft
            and release.get("prerelease") is False, "Unexpected Mcode Release")
    names = {filename(version, target) for target in TARGETS}
    expected = names | {name + ".sha256" for name in names}
    assets = release.get("assets", [])
    require(len(assets) == len(expected) and {a["name"] for a in assets} == expected, "Unexpected release assets")
    for a in assets:
        limit = MCODE_MAX_BYTES if a["name"] in names else 255
        require(type(a.get("size")) is int and 0 < a["size"] <= limit and
                re.fullmatch("sha256:[0-9a-f]{64}", a.get("digest") or ""), "Invalid release asset")
    return {a["name"]: a for a in assets}


def catalog(version, date, assets):
    packages = []
    for target in TARGETS:
        name = filename(version, target)
        os_name, arch = target.split("-")
        packages.append(dict(id=target, os=os_name, arch=arch, filename=name, size=assets[name]["size"],
                             sha256=assets[name]["digest"][7:], url=f"{PUBLIC}/mcode/releases/{version}/{name}",
                             backupUrl=f"{BACKUP}/mcode-v{version}/{name}"))
    return dict(version=version, pubDate=date, packages=packages)


def landing(data):
    rows = []
    labels = {"macos-arm64": "Mac · Apple Silicon", "macos-x64": "Mac · Intel", "windows-x64": "Windows · x64"}
    for p in data["packages"]:
        rows.append(f'''<section id="{p['id']}"><h2>{labels[p['id']]}</h2><span>{p['size']/2**20:.1f} MiB</span>
<p><a href="{p['url']}">R2 高速主线路</a> · <a href="{p['backupUrl']}">GitHub 备用线路</a></p>
<small>SHA-256</small><code>{p['sha256']}</code></section>''')
    html = """<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mcode 下载</title><style>
body{font:1rem/1.6 system-ui,sans-serif;margin:3rem auto;max-width:48rem;padding:0 1rem;color:#182c38;background:#f7faf9}
section{background:white;border:1px solid #bccdc8;padding:1rem 1.3rem;border-radius:.6rem;margin:1rem 0}
h2{display:inline;margin-right:1rem}a{color:#005e53}code{display:block;overflow-wrap:anywhere}
.recommended{border:2px solid #007864}.recommended h2::after{content:" · 推荐";font-size:.9rem;color:#007864}
</style><main><h1>Mcode 下载 · VERSION</h1><p>Mcode 与原 Meta API 客户端可独立并存。安装后保留原有配置，两个客户端共用元衡账号和余额。</p>
ROWS</main><script>
(async () => {
  let id;
  const ua = navigator.userAgent;
  if (/Windows.*(?:Win64|WOW64|x64)/i.test(ua)) id = 'windows-x64';
  if (/Macintosh/.test(ua) && navigator.maxTouchPoints < 2) {
    const hints = await navigator.userAgentData?.getHighEntropyValues(['architecture']);
    if (hints?.architecture === 'arm') id = 'macos-arm64';
    if (hints?.architecture === 'x86') id = 'macos-x64';
    if (!id) {
      const gl = document.createElement('canvas').getContext('webgl');
      const ext = gl?.getExtension('WEBGL_debug_renderer_info');
      const renderer = ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
      if (/Apple M|Apple GPU/i.test(renderer)) id = 'macos-arm64';
      if (/Intel|AMD|Radeon|NVIDIA/i.test(renderer)) id = 'macos-x64';
    }
  }
  document.getElementById(id)?.classList.add('recommended');
})().catch(() => {});
</script></html>"""
    return html.replace("VERSION", data["version"]).replace("ROWS", "\n".join(rows)).encode()


def public_verify(key, expected, target):
    result = core.run(["curl", "--http1.1", "--fail", "--silent", "--show-error", "--location",
                       "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "15",
                       "--max-time", "180", "--retry", "2", "--retry-all-errors", "--retry-max-time", "540",
                       "--output", str(target), "--write-out", "%{http_code}", f"{PUBLIC}/{key}"], 570)
    require(result == b"200" and target.stat().st_size == expected["size"]
            and file_info(target)["digest"] == expected["digest"], "Public object mismatch: " + key)
    target.unlink(missing_ok=True)


def sync(s3, bucket, directory, release, version, verify=public_verify):
    assets = validate_release(release, version)
    for name, asset in assets.items():
        path = directory / name
        require(all(asset[k] == v for k, v in file_info(path).items()), "Release file mismatch: " + name)
        if not name.endswith(".sha256"):
            side = directory / (name + ".sha256")
            require(side.stat().st_size < 256 and side.read_bytes() == checksum(asset), "Invalid checksum file")
    target = directory / "public-verification.tmp"
    for name, asset in assets.items():
        key = f"mcode/releases/{version}/{name}"
        core.store_asset(s3, bucket, key, directory / name, asset, MCODE_MAX_BYTES)
        verify(key, asset, target)
    # The single delivery concurrency group serializes catalog writers across versions.
    try:
        body = s3.get_object(Bucket=bucket, Key="mcode/downloads.json")["Body"]
        try:
            previous = core.version_number(json.load(body)["version"])
        finally:
            body.close()
    except Exception as exc:
        if core.response_code(exc) not in ("NoSuchKey", "404", "NotFound"):
            raise
    else:
        if tuple(map(int, previous.split("."))) > tuple(map(int, version.split("."))):
            print("A newer catalog is already published")
            return
    data = catalog(version, release["published_at"], assets)
    html = landing(data)
    for key, content, mime in [("mcode", html, "text/html"), ("mcode/index.html", html, "text/html"),
                               ("mcode/downloads.json", json.dumps(data).encode(), "application/json")]:
        s3.put_object(Bucket=bucket, Key=key, Body=content, CacheControl=NO_CACHE, ContentType=mime + "; charset=utf-8")
        verify(key, dict(size=len(content), digest="sha256:" + hashlib.sha256(content).hexdigest()), target)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version")
    parser.add_argument("--publish", type=Path)
    parser.add_argument("--stage", choices=TARGETS)
    args = parser.parse_args()
    version = core.version_number(args.version)
    require(version == args.version, "Expected a bare release version")
    require(os.environ.get("GITHUB_REPOSITORY", core.REPOSITORY) == core.REPOSITORY, "Unexpected repository")
    if args.stage:
        path = Path("out") / filename(version, args.stage)
        info = file_info(path)
        (path.parent / (path.name + ".sha256")).write_bytes(checksum(info))
        (path.parent / "receipt.json").write_text(json.dumps(receipt(version, args.stage, os.environ["MCODE_COMMIT"], info)))
    elif args.publish:
        publish(args.publish, version, os.environ["MCODE_COMMIT"])
    else:
        tag = "mcode-v" + version
        release = json.loads(core.run(["gh", "api", f"repos/{core.REPOSITORY}/releases/tags/{tag}"], 60))
        validate_release(release, version)
        with tempfile.TemporaryDirectory() as root:
            core.run(["gh", "release", "download", tag, "--repo", core.REPOSITORY, "--dir", root], 1800)
            s3, bucket = core.client_from_environment()
            sync(s3, bucket, Path(root), release, version)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        sys.exit(str(error) if isinstance(error, core.DeliveryError) else "Mcode delivery failed: " + type(error).__name__)
