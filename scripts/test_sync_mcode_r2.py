#!/usr/bin/env python3
"""Exercise Mcode delivery without contacting GitHub or R2."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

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
            path = self.root / mcode.filename(self.version, target)
            path.write_bytes(("installer " + target).encode())
            asset = mcode.file_info(path)
            side = self.root / (path.name + ".sha256")
            side.write_bytes(mcode.checksum(asset))
            assets.extend([asset, mcode.file_info(side)])
            folder = self.root / ("mcode-" + target)
            folder.mkdir()
            (folder / path.name).write_bytes(path.read_bytes())
            (folder / side.name).write_bytes(side.read_bytes())
            (folder / "receipt.json").write_text(json.dumps(mcode.receipt(self.version, target, self.sha, asset)))
        self.release = dict(tag_name="mcode-v0.1.0", draft=False, prerelease=False,
                            published_at="2026-12-04T00:00:00Z", assets=assets)

    def verify(self, key, expected, target):
        data = self.bucket.objects[key]["Body"]
        self.assertEqual(expected["size"], len(data))
        self.assertEqual(expected["digest"], "sha256:" + hashlib.sha256(data).hexdigest())
        self.checked.append(key)

    def sync(self, verify=None):
        mcode.sync(self.bucket, "bucket", self.root, self.release, self.version, verify or self.verify)

    def test_catalog_and_landing_serve_verified_dual_lines(self):
        self.sync()
        self.assertEqual(self.bucket.writes, self.checked)
        self.assertEqual(len(self.checked), 9)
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
            platform, arch = pkg["id"].split("-")
            self.assertEqual((pkg["os"], pkg["arch"]), (platform, arch))
            self.assertEqual(pkg["url"], f"{mcode.PUBLIC}/mcode/releases/0.1.0/{name}")
            self.assertEqual(pkg["backupUrl"], f"{mcode.BACKUP}/mcode-v0.1.0/{name}")
            for field in ("sha256", "url", "backupUrl"):
                self.assertIn(pkg[field], html)
            self.assertEqual(mcode.file_info(self.root / name)["digest"], "sha256:" + pkg["sha256"])
        for key, obj in objects.items():
            if key.startswith("mcode/releases/"):
                self.assertEqual(obj["ContentDisposition"], f'attachment; filename="{Path(key).name}"')
                self.assertEqual(obj["CacheControl"], mcode.core.CACHE_CONTROL)
            else:
                self.assertIn(key, ("mcode", "mcode/index.html", "mcode/downloads.json"))
                mime = "application/json" if key.endswith(".json") else "text/html"
                self.assertEqual(obj["ContentType"], mime + "; charset=utf-8")
                self.assertNotIn("ContentDisposition", obj)
                self.assertEqual(obj["CacheControl"], mcode.NO_CACHE)

    def test_accepts_electron_size_and_rejects_over_limit(self):
        asset = self.release["assets"][0]
        self.assertEqual(mcode.MCODE_MAX_BYTES, 512 * 1024 * 1024)
        asset["size"] = mcode.MCODE_MAX_BYTES
        mcode.validate_release(self.release, self.version)
        asset["size"] += 1
        with self.assertRaises(mcode.core.DeliveryError):
            mcode.validate_release(self.release, self.version)

    def test_bad_coordinates_and_release_metadata(self):
        for value in ("../0.1.0", "0.1.0-rc", "0.01.0"):
            with self.assertRaises(mcode.core.DeliveryError):
                mcode.core.version_number(value)
        for changes in (dict(tag_name="v0.1.0"), dict(draft=True), dict(prerelease=True),
                        dict(assets=self.release["assets"][:-1])):
            with self.assertRaises(mcode.core.DeliveryError):
                mcode.validate_release({**self.release, **changes}, self.version)

    def test_same_size_conflict_is_never_overwritten(self):
        asset = self.release["assets"][0]
        key = "mcode/releases/0.1.0/" + asset["name"]
        self.bucket.objects[key] = {"Body": b"x" * asset["size"]}
        with self.assertRaises(mcode.core.DeliveryError):
            self.sync()
        self.assertFalse(self.bucket.writes)

    def test_corrupt_checksum_prevents_first_write(self):
        side = self.release["assets"][1]
        path = self.root / side["name"]
        path.write_bytes(b"wrong digest")
        side.update(mcode.file_info(path))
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
        self.assertEqual(len(self.bucket.writes), 9)
        self.sync()
        self.assertEqual(self.bucket.writes[9:], ["mcode", "mcode/index.html", "mcode/downloads.json"])

    def test_older_delivery_preserves_current_catalog_and_pages(self):
        self.bucket.objects["mcode/downloads.json"] = {"Body": b'{"version":"0.2.0"}'}
        self.sync()
        self.assertEqual(len(self.bucket.writes), 6)
        self.assertNotIn("mcode", self.bucket.objects)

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

    def test_publish_checks_uploaded_assets_before_revealing_draft(self):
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
        self.assertEqual(len([a for a in upload if a.startswith(str(self.root))]), 6)

    def test_published_release_conflict_never_uploads_or_edits(self):
        self.release["assets"][0]["digest"] = "sha256:" + "0" * 64
        view = mcode.subprocess.CompletedProcess([], 0, stdout=b"42")
        with patch.object(mcode.subprocess, "run", return_value=view), \
                patch.object(mcode.core, "run", return_value=json.dumps(self.release).encode()) as gh:
            with self.assertRaisesRegex(mcode.core.DeliveryError, "Refusing to replace"):
                mcode.publish(self.root, self.version, self.sha)
        gh.assert_called_once_with(["gh", "api", f"repos/{mcode.core.REPOSITORY}/releases/42"], 900)

    def test_receipts_bind_digest_version_commit_and_target(self):
        self.assertEqual(len(mcode.collect(self.root, self.version, self.sha)), 6)
        with self.assertRaises(mcode.core.DeliveryError):
            mcode.collect(self.root, self.version, "b" * 40)
        first = self.root / "mcode-macos-arm64" / "receipt.json"
        data = json.loads(first.read_text())
        for key, wrong in (("package_id", "windows-x64"), ("version", "1.0.0"), ("sha256", "invalid")):
            first.write_text(json.dumps({**data, key: wrong}))
            with self.assertRaises(mcode.core.DeliveryError):
                mcode.collect(self.root, self.version, self.sha)


if __name__ == "__main__":
    unittest.main()
