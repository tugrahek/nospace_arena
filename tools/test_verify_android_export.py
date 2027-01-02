"""Offline negative controls for Android artifact acceptance; no key, device or provider access."""

import argparse
import io
from pathlib import Path
import struct
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET
import zipfile

import verify_android_export as audit

SESSION_METHODS = {"ensureGuest", "linkGoogle", "prepareRecovery", "confirmRecovery",
                   "cancelRecovery", "requestIdentityIdToken"}
LEGACY_METHODS = {"initialize(JJ)V", "signIn(JJ)V", "signOut(JJ)V", "requestIdToken(JJZ)V",
                  "recovery(JJLjava/lang/String;Ljava/lang/String;J[Ljava/lang/String;)V",
                  "paidSpend(JJLjava/lang/String;Ljava/lang/String;J[Ljava/lang/String;)V",
                  "capturePaidSpend(JLjava/lang/String;Ljava/lang/String;J)Ljava/lang/String;"}


def runtime_archive(bundle=False):
    """Represent runtime packaging independently of native method definitions."""
    memory = io.BytesIO()
    prefix = "base/" if bundle else ""
    assets = "assetPackInstallTime/assets/" if bundle else "assets/"
    with zipfile.ZipFile(memory, "w") as archive:
        for name in ["project.binary", "scripts/monetization/backend_api_client.gdc",
                     "scripts/monetization/purchase_service.gdc"]:
            archive.writestr(assets + name, b"synthetic")
        archive.writestr(prefix + ("resources.pb" if bundle else "resources.arsc"), b"synthetic")
        archive.writestr("base/dex/classes.dex" if bundle else "classes.dex", b"synthetic")
        for name in ["libgodot_android.so", "libc++_shared.so"]:
            archive.writestr(prefix + "lib/arm64-v8a/" + name, elf())
    memory.seek(0)
    return zipfile.ZipFile(memory)


def runtime_classes():
    return {"L" + name.replace(".", "/") + ";" for name in audit.REGISTRATIONS.values()} | {
        "Lcom/google/firebase/auth/FirebaseAuth;", "Lcom/android/billingclient/api/BillingClient;"}


def manifest(debug=True):
    """Make a synthetic accepted manifest without real provider configuration."""
    root = ET.Element("manifest", {"package": audit.PACKAGE, audit.ANDROID + "versionCode": "1",
                                  audit.ANDROID + "versionName": "0.1.0"})
    ET.SubElement(root, "uses-sdk", {audit.ANDROID + "minSdkVersion": "24", audit.ANDROID + "targetSdkVersion": "36"})
    app = ET.SubElement(root, "application", {audit.ANDROID + "debuggable": str(debug).lower(), audit.ANDROID + "allowBackup": "false"})
    entries = [("org.godotengine.plugin.v2." + name, value) for name, value in audit.REGISTRATIONS.items()]
    for name, value in entries + [("com.google.android.gms.ads.APPLICATION_ID", "ca-app-pub-3940256099942544~3347511713")]:
        ET.SubElement(app, "meta-data", {audit.ANDROID + "name": name, audit.ANDROID + "value": value})
    for name in ["android.permission.INTERNET", "android.permission.ACCESS_NETWORK_STATE", "com.android.vending.BILLING"]:
        ET.SubElement(root, "uses-permission", {audit.ANDROID + "name": name})
    return root


def elf(alignment=16384, address=0):
    """Represent one arm64 ELF LOAD segment without executing native code."""
    data = bytearray(120)
    data[:6] = b"\x7fELF\x02\x01"
    struct.pack_into("<H", data, 18, 183)
    struct.pack_into("<Q", data, 32, 64)
    struct.pack_into("<HH", data, 54, 56, 1)
    struct.pack_into("<I", data, 64, 1)
    struct.pack_into("<QQ", data, 72, 0, address)
    struct.pack_into("<Q", data, 112, alignment)
    return bytes(data)


class ExportAuditTests(unittest.TestCase):
    def test_each_current_session_method_is_required_in_apk_and_aab(self):
        current = LEGACY_METHODS | {name + "(JJ)V" for name in SESSION_METHODS}
        for bundle in [False, True]:
            for name in SESSION_METHODS:
                with self.subTest(bundle=bundle, missing=name), runtime_archive(bundle) as archive:
                    methods = current - {name + "(JJ)V"}
                    with patch.object(audit, "dex_interface", return_value=(runtime_classes(), methods)):
                        with self.assertRaisesRegex(ValueError, "missing-dex-runtime-interface"):
                            audit.archive_content(archive, bundle)

    def test_current_apk_interface_passes_with_all_session_descriptors(self):
        current = LEGACY_METHODS | {name + "(JJ)V" for name in SESSION_METHODS}
        with runtime_archive() as archive, patch.object(audit, "dex_interface", return_value=(runtime_classes(), current)):
            result = audit.archive_content(archive, False)
        self.assertEqual(set(result["requiredJniSignatures"]), current)

    def test_expected_debug_and_release_manifest(self):
        for debug in [True, False]:
            self.assertEqual(audit.check_manifest(manifest(debug), debug)["debuggable"], debug)

    def test_wrong_package_or_sdk_rejected(self):
        for kind in ["package", "sdk"]:
            root = manifest()
            if kind == "package": root.set("package", "com.example.unrelated")
            else: root.find("uses-sdk").set(audit.ANDROID + "targetSdkVersion", "35")
            with self.assertRaises(ValueError): audit.check_manifest(root, True)

    def test_release_debuggable_rejected(self):
        with self.assertRaisesRegex(ValueError, "debuggable-drift"):
            audit.check_manifest(manifest(), False)

    def test_backup_or_cleartext_rejected(self):
        for setting in ["allowBackup", "usesCleartextTraffic"]:
            root = manifest(); root.find("application").set(audit.ANDROID + setting, "true")
            with self.assertRaises(ValueError): audit.check_manifest(root, True)

    def test_missing_or_duplicate_plugin_rejected(self):
        for duplicate in [False, True]:
            root = manifest(); app = root.find("application"); registration = app.find("meta-data")
            if duplicate: app.append(ET.fromstring(ET.tostring(registration)))
            else: app.remove(registration)
            with self.assertRaises(ValueError): audit.check_manifest(root, True)

    def test_non_test_ad_identity_rejected(self):
        root = manifest(); root.find("application").findall("meta-data")[-1].set(audit.ANDROID + "value", "synthetic-other-app")
        with self.assertRaisesRegex(ValueError, "non-test-ad-identity"): audit.check_manifest(root, True)

    def test_missing_network_permission_rejected(self):
        root = manifest(); root.remove(root.findall("uses-permission")[0])
        with self.assertRaisesRegex(ValueError, "missing-runtime-permission"): audit.check_manifest(root, True)

    def test_elf_alignment_and_congruence(self):
        self.assertEqual(audit.elf_segments(elf())[0]["alignment"], 16384)
        for data in [elf(4096), elf(address=4096)]:
            with self.assertRaisesRegex(ValueError, "elf-16k-alignment-failed"): audit.elf_segments(data)

    def test_wrong_native_machine_rejected(self):
        data = bytearray(elf()); struct.pack_into("<H", data, 18, 62)
        with self.assertRaisesRegex(ValueError, "invalid-arm64-elf"): audit.elf_segments(bytes(data))

    def test_unresolved_or_substituted_dependency_rejected(self):
        accepted = "debugRuntimeClasspath\n" + "\n".join(audit.DEPENDENCIES)
        self.assertEqual(len(audit.dependency_report(accepted)), 7)
        for text in [accepted + " FAILED", accepted.replace("auth:24.0.1", "auth:24.0.1 -> 25.0.0"), "debugRuntimeClasspath"]:
            with self.assertRaises(ValueError): audit.dependency_report(text)

    def test_private_or_development_archive_entry_rejected(self):
        for name in ["assets/test/probe.gd", "base/assets/docs/private.md", "assets/key.jks"]:
            memory = io.BytesIO()
            with zipfile.ZipFile(memory, "w") as archive: archive.writestr(name, b"synthetic")
            with zipfile.ZipFile(memory) as archive:
                with self.assertRaisesRegex(ValueError, "private-or-development-asset"): audit.archive_content(archive, False)

    def test_dex_string_hits_without_defined_class_do_not_pass(self):
        data = bytearray(112); data[:8] = b"dex\n035\x00"
        data.extend(audit.PLUGIN.encode() + b"paidSpend")
        self.assertEqual(audit.dex_interface(bytes(data)), (set(), set()))

    def test_dex_prototype_distinguishes_stale_overload(self):
        data = bytearray(20)
        struct.pack_into("<III", data, 0, 0, 0, 12)
        struct.pack_into("<IHH", data, 12, 2, 1, 1)
        self.assertEqual(audit.dex_prototype(bytes(data), 0, ["V", "J"]), "(JJ)V")
        self.assertIn("signIn(JJ)V", audit.JNI_SIGNATURES)
        self.assertNotIn("signIn(J)V", audit.JNI_SIGNATURES)

    def test_apk_wrong_certificate_rejected(self):
        args = argparse.Namespace(cert_sha256="ab" * 32, kind="apk", java_home=Path("jdk"), build_tools=Path("sdk"), artifact=Path("app.apk"))
        with patch.object(audit, "tool", return_value="Signer #1 certificate SHA-256 digest: " + "cd" * 32):
            with self.assertRaisesRegex(ValueError, "apk-signature-identity-mismatch"): audit.signing(args)

    def test_aab_unsigned_payload_rejection_propagates(self):
        args = argparse.Namespace(cert_sha256="ab" * 32, kind="aab", java_home=Path("jdk"), artifact=Path("app.aab"))
        with patch.object(audit, "tool", side_effect=ValueError("artifact-tool-rejected")):
            with self.assertRaisesRegex(ValueError, "artifact-tool-rejected"): audit.signing(args)

    def test_malformed_binary_xml_rejected(self):
        with self.assertRaisesRegex(ValueError, "invalid-binary-manifest"): audit.binary_manifest(b"not-xml")
        with self.assertRaisesRegex(ValueError, "invalid-xml-chunk"): audit.binary_manifest(b"\x03\x00\x08\x00\x10\x00\x00\x00" + struct.pack("<HHI", 1, 8, 0))

    def test_truncated_bundle_dependency_metadata_rejected(self):
        with self.assertRaisesRegex(ValueError, "truncated-library-metadata"):
            audit.bundle_dependencies(b"\x0a\x05ab")

    def test_base_and_installtime_assets_require_one_complete_root(self):
        suffixes = ["project.binary", "scripts/monetization/backend_api_client.gdc", "scripts/monetization/purchase_service.gdc"]
        base = ["base/assets/" + name for name in suffixes]
        pack = ["assetPackInstallTime/assets/" + name for name in suffixes]
        self.assertEqual(audit.runtime_assets(base, True), "base")
        self.assertEqual(audit.runtime_assets(pack, True), "assetPackInstallTime")
        for names in [base + pack, pack[:-1], []]:
            with self.assertRaises(ValueError): audit.runtime_assets(names, True)

    def test_asset_delivery_must_be_installtime_and_fused(self):
        namespace = "http://schemas.android.com/apk/distribution"
        xml = '<manifest xmlns:dist="' + namespace + '" package="' + audit.PACKAGE + '" split="assetPackInstallTime"><dist:module dist:type="asset-pack"><dist:fusing dist:include="true"/><dist:delivery><dist:install-time/></dist:delivery></dist:module></manifest>'
        audit.check_asset_delivery(ET.fromstring(xml))
        for invalid in [xml.replace("install-time", "on-demand"), xml.replace('include="true"', 'include="false"')]:
            with self.assertRaises(ValueError): audit.check_asset_delivery(ET.fromstring(invalid))

    def test_bundle_metadata_must_contain_actual_pinned_versions(self):
        def field(number, value):
            return bytes([number * 8 + 2, len(value)]) + value
        libraries = []
        for coordinate in audit.DEPENDENCIES:
            group, name, version = coordinate.split(":")
            identifier = b"".join(field(n, v.encode()) for n, v in [(1, group), (2, name), (5, version)])
            libraries.append(field(1, field(1, identifier)))
        accepted = b"".join(libraries)
        self.assertEqual(audit.bundle_dependencies(accepted), sorted(audit.DEPENDENCIES))
        with self.assertRaisesRegex(ValueError, "bundle-dependency-identity-drift"):
            audit.bundle_dependencies(accepted.replace(b"24.0.1", b"25.0.0"))


if __name__ == "__main__":
    unittest.main()
