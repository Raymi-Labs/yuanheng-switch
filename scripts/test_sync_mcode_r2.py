#!/usr/bin/env python3
"""Exercise Mcode delivery without contacting GitHub or R2."""
import base64
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from urllib.parse import urljoin
from unittest.mock import patch

if __package__:
    from .test_sync_desktop_r2 import Missing, Storage
else:
    from test_sync_desktop_r2 import Missing, Storage

spec = importlib.util.spec_from_file_location("mcode", Path(__file__).with_name("sync-mcode-r2.py"))
mcode = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mcode)


class Bucket(Storage):
    def get_object(self, Bucket, Key, IfMatch=None):
        if Key not in self.objects:
            raise Missing()
        return {"Body": io.BytesIO(self.objects[Key]["Body"])}

    def put_object(self, **args):
        if args["Key"].startswith("mcode/releases/"):
            return super().put_object(**args)
        self.objects[args["Key"]] = args
        self.writes.append(args["Key"])


class McodeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bucket = Bucket()
        self.version = "0.1.0"
        self.sha = "a" * 40
        self.checked = []
        assets = []

        for target in mcode.TARGETS:
            names = mcode.target_asset_names(self.version, target)
            folder = self.root / ("mcode-" + target)
            folder.mkdir()
            target_files = {}
            for name in names:
                if name.endswith(".sha256"):
                    continue
                data = ("verified payload for " + name + "\n").encode()
                path = self.root / name
                path.write_bytes(data)
                (folder / name).write_bytes(data)
                target_files[name] = mcode.file_info(path)

            primary = target_files[mcode.filename(self.version, target)]
            side_name = primary["name"] + ".sha256"
            side_path = self.root / side_name
            side_path.write_bytes(mcode.checksum(primary))
            (folder / side_name).write_bytes(side_path.read_bytes())
            target_files[side_name] = mcode.file_info(side_path)
            assets.extend(target_files[name] for name in names)
            (folder / "receipt.json").write_text(
                json.dumps(mcode.receipt(self.version, target, self.sha, primary, target_files), sort_keys=True)
            )

        self.release = dict(
            tag_name="mcode-v0.1.0",
            draft=False,
            prerelease=False,
            published_at="2026-12-04T00:00:00Z",
            assets=assets,
        )

    def verify(self, key, expected, target):
        data = self.bucket.objects[key]["Body"]
        self.assertEqual(expected["size"], len(data))
        self.assertEqual(expected["digest"], "sha256:" + hashlib.sha256(data).hexdigest())
        self.checked.append(key)

    def sync(self, verify=None):
        mcode.sync(self.bucket, "bucket", self.root, self.release, self.version, verify or self.verify)

    def test_stage_cli_receipt_binds_all_macos_assets(self):
        self._run_stage("macos-arm64")
        out = self.root / "out"
        primary = mcode.filename(self.version, "macos-arm64")
        receipt = json.loads((out / "receipt.json").read_text())
        expected_names = set(mcode.target_asset_names(self.version, "macos-arm64"))
        self.assertEqual(set(receipt["files"]), expected_names)
        self.assertEqual((out / (primary + ".sha256")).read_bytes(), mcode.checksum(mcode.file_info(out / primary)))
        for name in expected_names:
            info = mcode.file_info(out / name)
            self.assertEqual(receipt["files"][name], {"size": info["size"], "sha256": info["digest"][7:]})
        self.assertEqual(receipt["filename"], primary)

    def test_stage_cli_receipt_binds_windows_installer_sidecar_and_blockmap(self):
        self._run_stage("windows-x64")
        out = self.root / "out"
        primary = mcode.filename(self.version, "windows-x64")
        receipt = json.loads((out / "receipt.json").read_text())
        self.assertEqual(set(receipt["files"]), set(mcode.target_asset_names(self.version, "windows-x64")))
        self.assertIn(primary + ".sha256", receipt["files"])
        self.assertIn(primary + ".blockmap", receipt["files"])

    def _run_stage(self, target):
        out = self.root / "out"
        out.mkdir()
        for name in mcode.target_asset_names(self.version, target):
            if name.endswith(".sha256"):
                continue
            (out / name).write_bytes(("build output " + name).encode())
        previous = Path.cwd()
        with patch.object(mcode.sys, "argv", ["sync-mcode-r2.py", self.version, "--stage", target]), \
                patch.dict(mcode.os.environ, {"MCODE_COMMIT": self.sha, "GITHUB_REPOSITORY": mcode.core.REPOSITORY}):
            try:
                os.chdir(self.root)
                mcode.main()
            finally:
                os.chdir(previous)

    def test_sync_uploads_all_eleven_assets_before_five_mutable_pointers(self):
        self.sync()
        objects = self.bucket.objects
        immutable = [key for key in self.bucket.writes if key.startswith("mcode/releases/")]
        mutable = [key for key in self.bucket.writes if not key.startswith("mcode/releases/")]
        self.assertEqual(len(immutable), 11)
        self.assertEqual(mutable, [
            "mcode/update/latest-mac.yml",
            "mcode/update/latest.yml",
            "mcode",
            "mcode/index.html",
            "mcode/downloads.json",
        ])
        self.assertEqual(self.bucket.writes, self.checked)

        mac = objects["mcode/update/latest-mac.yml"]["Body"].decode()
        windows = objects["mcode/update/latest.yml"]["Body"].decode()
        arm_name = f"Mcode-{self.version}-arm64.zip"
        intel_name = f"Mcode-{self.version}-x64.zip"
        windows_name = f"Mcode-{self.version}-x64.exe"
        arm_sha = base64.b64encode(hashlib.sha512((self.root / arm_name).read_bytes()).digest()).decode()
        intel_sha = base64.b64encode(hashlib.sha512((self.root / intel_name).read_bytes()).digest()).decode()
        windows_sha = base64.b64encode(hashlib.sha512((self.root / windows_name).read_bytes()).digest()).decode()
        self.assertEqual(mac, (
            f"version: {self.version}\nfiles:\n"
            f"  - url: ../releases/{self.version}/{arm_name}\n    sha512: {arm_sha}\n    size: {(self.root / arm_name).stat().st_size}\n"
            f"  - url: ../releases/{self.version}/{intel_name}\n    sha512: {intel_sha}\n    size: {(self.root / intel_name).stat().st_size}\n"
            f"path: ../releases/{self.version}/{arm_name}\nsha512: {arm_sha}\nreleaseDate: '{self.release['published_at']}'\n"
        ))
        self.assertEqual(windows, (
            f"version: {self.version}\nfiles:\n"
            f"  - url: ../releases/{self.version}/{windows_name}\n    sha512: {windows_sha}\n    size: {(self.root / windows_name).stat().st_size}\n"
            f"path: ../releases/{self.version}/{windows_name}\nsha512: {windows_sha}\nreleaseDate: '{self.release['published_at']}'\n"
        ))
        for name in (arm_name, intel_name):
            file_url = next(line.split(": ", 1)[1] for line in mac.splitlines() if line.startswith("  - url:") and name in line)
            self.assertEqual(urljoin(f"{mcode.PUBLIC}/mcode/update/latest-mac.yml", file_url),
                             f"{mcode.PUBLIC}/mcode/releases/{self.version}/{name}")
        for key in mutable:
            self.assertEqual(objects[key]["CacheControl"], mcode.NO_CACHE)
        self.assertEqual(objects["mcode/update/latest-mac.yml"]["ContentType"], "text/yaml; charset=utf-8")
        self.assertEqual(objects["mcode/update/latest.yml"]["ContentType"], "text/yaml; charset=utf-8")
        self.assertEqual(objects["mcode/downloads.json"]["ContentType"], "application/json; charset=utf-8")
        catalog = json.loads(objects["mcode/downloads.json"]["Body"])
        self.assertEqual([p["filename"] for p in catalog["packages"]], [mcode.filename(self.version, t) for t in mcode.TARGETS])
        self.assertTrue(all(p["filename"].endswith((".dmg", ".exe")) for p in catalog["packages"]))

    def test_catalog_and_landing_still_list_only_three_installers(self):
        self.sync()
        objects = self.bucket.objects
        catalog = json.loads(objects["mcode/downloads.json"]["Body"])
        self.assertEqual(catalog["pubDate"], self.release["published_at"])
        self.assertEqual(catalog["version"], self.version)
        self.assertEqual([p["id"] for p in catalog["packages"]], list(mcode.TARGETS))
        html = objects["mcode"]["Body"].decode()
        self.assertEqual(html, objects["mcode/index.html"]["Body"].decode())
        for field in ("viewport", "Apple Silicon", "Intel", "Windows", "独立并存", "SHA-256", "推荐"):
            self.assertIn(field, html)
        for pkg in catalog["packages"]:
            name = pkg["filename"]
            self.assertEqual(
                pkg["url"],
                f"{mcode.PUBLIC}/mcode/releases/{self.version}/{name}",
            )
            self.assertEqual(
                pkg["directUrl"],
                f"https://meta-api.com/mcode/releases/{self.version}/{name}",
            )
            self.assertEqual(
                pkg["backupUrl"],
                f"{mcode.BACKUP}/mcode-v{self.version}/{name}",
            )
            relative = f"./releases/{self.version}/{name}"
            self.assertIn(f'href="{relative}">官方高速主线路</a>', html)
            self.assertIn('<base href="/mcode/">', html)
            for host in ("meta-api.com", "download.meta-api.vip"):
                for entry in ("/mcode", "/mcode/", "/mcode/index.html"):
                    self.assertEqual(urljoin(urljoin(f"https://{host}{entry}", "/mcode/"), relative),
                                     f"https://{host}/mcode/releases/{self.version}/{name}")
            self.assertIn(pkg["url"], html)
            self.assertIn(pkg["backupUrl"], html)
            self.assertTrue(pkg["filename"].endswith((".dmg", ".exe")))
            self.assertNotIn(".zip", pkg["filename"])
            self.assertNotIn(".blockmap", pkg["filename"])

    def test_collect_rejects_tampered_or_missing_zip_and_blockmap(self):
        for target, suffix in (("macos-arm64", ".zip"), ("macos-x64", ".zip.blockmap")):
            folder = self.root / ("mcode-" + target)
            name = next(name for name in mcode.target_asset_names(self.version, target) if name.endswith(suffix))
            original = (folder / name).read_bytes()
            (folder / name).write_bytes(b"tampered payload")
            with self.assertRaises(mcode.core.DeliveryError):
                mcode.collect(self.root, self.version, self.sha)
            (folder / name).write_bytes(original)
            (folder / name).unlink()
            with self.assertRaises(mcode.core.DeliveryError):
                mcode.collect(self.root, self.version, self.sha)
            (folder / name).write_bytes(original)

    def test_sync_rejects_tampered_or_missing_update_payload_before_any_write(self):
        for name in ("Mcode-0.1.0-arm64.zip", "Mcode-0.1.0-x64.zip.blockmap"):
            original = (self.root / name).read_bytes()
            (self.root / name).write_bytes(b"tampered payload")
            with self.assertRaises(mcode.core.DeliveryError):
                self.sync()
            self.assertEqual(self.bucket.writes, [])
            (self.root / name).write_bytes(original)
            (self.root / name).unlink()
            with self.assertRaises(mcode.core.DeliveryError):
                self.sync()
            self.assertEqual(self.bucket.writes, [])
            (self.root / name).write_bytes(original)

    def test_blockmap_has_its_own_size_limit(self):
        blockmap = next(asset for asset in self.release["assets"] if asset["name"].endswith(".blockmap"))
        blockmap["size"] = mcode.BLOCKMAP_MAX_BYTES + 1
        with self.assertRaises(mcode.core.DeliveryError):
            mcode.validate_release(self.release, self.version)

    def test_installer_and_checksum_size_limits(self):
        installer = next(asset for asset in self.release["assets"] if asset["name"].endswith(".dmg"))
        checksum = next(asset for asset in self.release["assets"] if asset["name"].endswith(".sha256"))
        installer["size"] = mcode.MCODE_MAX_BYTES
        checksum["size"] = 255
        mcode.validate_release(self.release, self.version)
        installer["size"] = mcode.MCODE_MAX_BYTES + 1
        with self.assertRaises(mcode.core.DeliveryError):
            mcode.validate_release(self.release, self.version)
        installer["size"] = mcode.file_info(self.root / installer["name"])["size"]
        checksum["size"] = 256
        with self.assertRaises(mcode.core.DeliveryError):
            mcode.validate_release(self.release, self.version)

    def test_bad_published_at_is_rejected_before_any_r2_write(self):
        for value in ("2026-12-04T00:00:00Z'\nattacker: yes", "not-a-date", "2026-02-30T00:00:00Z"):
            release_date = self.release["published_at"]
            self.release["published_at"] = value
            with self.assertRaises(mcode.core.DeliveryError):
                self.sync()
            self.assertEqual(self.bucket.writes, [])
            self.release["published_at"] = release_date

    def test_older_delivery_uploads_immutable_assets_without_changing_any_pointer(self):
        existing = {
            "mcode/downloads.json": b'{"version":"0.2.0"}',
            "mcode/update/latest-mac.yml": b"version: 0.2.0\nfiles:\n  - url: ../releases/0.2.0/Mcode-0.2.0-arm64.zip\n    sha512: a\n    size: 1\nreleaseDate: '2026-12-05T00:00:00Z'\n",
            "mcode/update/latest.yml": b"version: 0.2.0\nfiles:\n  - url: ../releases/0.2.0/Mcode-0.2.0-x64.exe\n    sha512: a\n    size: 1\nreleaseDate: '2026-12-05T00:00:00Z'\n",
            "mcode": b"current landing",
            "mcode/index.html": b"current index",
        }
        for key, content in existing.items():
            self.bucket.objects[key] = {"Body": content}

        self.sync()

        self.assertEqual(len(self.bucket.writes), 11)
        self.assertTrue(all(key.startswith("mcode/releases/0.1.0/") for key in self.bucket.writes))
        for key, content in existing.items():
            self.assertEqual(self.bucket.objects[key]["Body"], content)
        self.assertEqual(len(self.checked), 11)

    def test_same_size_conflict_is_never_overwritten(self):
        asset = self.release["assets"][0]
        key = "mcode/releases/0.1.0/" + asset["name"]
        self.bucket.objects[key] = {"Body": b"x" * asset["size"]}
        with self.assertRaises(mcode.core.DeliveryError):
            self.sync()
        self.assertFalse(self.bucket.writes)

    def test_failed_public_probe_resumes_without_replacing_assets(self):
        def fail(*args):
            raise mcode.core.DeliveryError("failed HTTP check")

        with self.assertRaises(mcode.core.DeliveryError):
            self.sync(fail)
        self.assertEqual(len(self.bucket.writes), 1)
        self.sync()
        self.assertEqual(len(self.bucket.writes), 16)
        self.sync()
        self.assertEqual(self.bucket.writes[-5:], [
            "mcode/update/latest-mac.yml", "mcode/update/latest.yml", "mcode", "mcode/index.html", "mcode/downloads.json"
        ])

    def test_public_probe_verifies_status_size_and_digest(self):
        key = "mcode/downloads.json"
        target = self.root / "probe.tmp"
        target.write_bytes(b"{}")
        expected = mcode.file_info(target)
        for status, body in [(b"204", b"{}"), (b"200", b"{ }"), (b"200", b"[]")]:
            target.write_bytes(body)
            with patch.object(mcode.core, "run", return_value=status):
                with self.assertRaisesRegex(mcode.core.DeliveryError, "Public object mismatch"):
                    mcode.public_verify(key, expected, target)
        target.write_bytes(b"{}")
        with patch.object(mcode.core, "run", return_value=b"200") as curl:
            mcode.public_verify(key, expected, target)
        curl.assert_called_once()
        self.assertNotIn("--header", curl.call_args.args[0])
        self.assertFalse(target.exists())

    def test_publish_checks_all_assets_before_revealing_draft(self):
        draft = {**self.release, "draft": True}
        commands = []

        def gh(command, timeout):
            commands.append(command)
            if command[1:3] == ["release", "view"]:
                return b"42"
            if command[1] == "api":
                uploaded = any(c[1:3] == ["release", "upload"] for c in commands)
                return json.dumps(draft if uploaded else {**draft, "assets": []}).encode()
            return b""

        missing = mcode.subprocess.CompletedProcess([], 1, stderr=b"release not found")
        with patch.object(mcode.subprocess, "run", return_value=missing), patch.object(mcode.core, "run", gh), \
                patch.dict(mcode.os.environ, {"GITHUB_SHA": "b" * 40}):
            mcode.publish(self.root, self.version, self.sha)
        self.assertIn("--draft", commands[0])
        self.assertIn("--latest=false", commands[0])
        self.assertIn("--latest=false", commands[-1])
        self.assertEqual(commands[-1][1:3], ["release", "edit"])
        self.assertIn("--draft=false", commands[-1])
        upload = next(c for c in commands if c[1:3] == ["release", "upload"])
        self.assertEqual(len([arg for arg in upload if arg.startswith(str(self.root))]), 11)

    def test_published_release_conflict_never_uploads_or_edits(self):
        self.release["assets"][0]["digest"] = "sha256:" + "0" * 64
        view = mcode.subprocess.CompletedProcess([], 0, stdout=b"42")
        with patch.object(mcode.subprocess, "run", return_value=view), \
                patch.object(mcode.core, "run", return_value=json.dumps(self.release).encode()) as gh:
            with self.assertRaisesRegex(mcode.core.DeliveryError, "Refusing to replace"):
                mcode.publish(self.root, self.version, self.sha)
        gh.assert_called_once_with(["gh", "api", f"repos/{mcode.core.REPOSITORY}/releases/42"], 900)

    def test_receipts_bind_all_asset_digests_version_commit_and_target(self):
        self.assertEqual(len(mcode.collect(self.root, self.version, self.sha)), 11)
        with self.assertRaises(mcode.core.DeliveryError):
            mcode.collect(self.root, self.version, "b" * 40)
        first = self.root / "mcode-macos-arm64" / "receipt.json"
        original = first.read_text()
        data = json.loads(original)
        for key, wrong in (("package_id", "windows-x64"), ("version", "1.0.0"), ("sha256", "invalid")):
            first.write_text(json.dumps({**data, key: wrong}))
            with self.assertRaises(mcode.core.DeliveryError):
                mcode.collect(self.root, self.version, self.sha)
            first.write_text(original)
        for target, suffix in (("macos-arm64", ".zip"), ("macos-x64", ".zip.blockmap"), ("windows-x64", ".blockmap")):
            folder = self.root / ("mcode-" + target)
            name = next(name for name in mcode.target_asset_names(self.version, target) if name.endswith(suffix))
            receipt_path = folder / "receipt.json"
            receipt = json.loads(receipt_path.read_text())
            receipt["files"].pop(name)
            receipt_path.write_text(json.dumps(receipt))
            with self.assertRaises(mcode.core.DeliveryError):
                mcode.collect(self.root, self.version, self.sha)
            receipt["files"][name] = {"size": 1, "sha256": "0" * 64}
            receipt_path.write_text(json.dumps(receipt))


if __name__ == "__main__":
    unittest.main()
