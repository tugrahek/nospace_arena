"""Small retained fixtures only; set TEMP/TMP to the approved artifact directory before running."""

import io
from pathlib import Path
import tempfile
import unittest
import zipfile

import verify_android_account_package as audit

MANIFEST = f'''<manifest xmlns:android="http://schemas.android.com/apk/res/android">
<uses-sdk android:minSdkVersion="24"/><application><meta-data
android:name="org.godotengine.plugin.v2.NoSpaceAccount"
android:value="com.tugrahek.nospace.auth.NoSpaceAccountPlugin"/></application></manifest>'''


class PackageAuditTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="p3-package-"))

    def aar(self, manifest=MANIFEST, missing="", methods=audit.REQUIRED_JNI, private=False):
        jar = io.BytesIO()
        with zipfile.ZipFile(jar, "w") as classes:
            for name in audit.REQUIRED_CLASSES:
                if name != missing:
                    classes.writestr(audit.PACKAGE + name + ".class", " ".join(methods).encode())
        filename = self.root / "fixture.aar"
        with zipfile.ZipFile(filename, "w") as archive:
            archive.writestr("AndroidManifest.xml", manifest)
            archive.writestr("classes.jar", jar.getvalue())
            if private:
                archive.writestr("res/values/values.xml", '<resources><string name="nospace_firebase_project_id">synthetic</string></resources>')
        return filename

    def test_current_interface_passes(self):
        self.assertEqual(audit.inspect_aar(self.aar())["staticAudit"], "PASS")

    def test_each_guest_recovery_and_identity_entry_is_required(self):
        session = {"ensureGuest", "linkGoogle", "prepareRecovery", "confirmRecovery",
                   "cancelRecovery", "requestIdentityIdToken"}
        current = {"initialize", "signIn", "signOut", "requestIdToken", "recovery", "paidSpend", "capturePaidSpend"} | session
        for name in session:
            with self.subTest(missing=name), self.assertRaisesRegex(ValueError, "missing-jni-interface"):
                audit.inspect_aar(self.aar(methods=sorted(current - {name})))

    def test_stale_paid_journal_class_rejected(self):
        with self.assertRaisesRegex(ValueError, "missing-native-class"):
            audit.inspect_aar(self.aar(missing="PaidSpendJournal"))

    def test_stale_jni_method_rejected(self):
        with self.assertRaisesRegex(ValueError, "missing-jni-interface"):
            audit.inspect_aar(self.aar(methods=audit.REQUIRED_JNI[:-1]))

    def test_wrong_or_duplicate_registration_rejected(self):
        with self.assertRaisesRegex(ValueError, "invalid-plugin-registration"):
            audit.inspect_aar(self.aar(manifest=MANIFEST.replace("NoSpaceAccountPlugin", "OtherPlugin")))
        metadata = MANIFEST.split("<application>")[1].split("</application>")[0]
        with self.assertRaisesRegex(ValueError, "invalid-plugin-registration"):
            audit.inspect_aar(self.aar(manifest=MANIFEST.replace(metadata, metadata + metadata)))

    def test_changed_minimum_sdk_rejected(self):
        with self.assertRaisesRegex(ValueError, "invalid-minimum-sdk"):
            audit.inspect_aar(self.aar(manifest=MANIFEST.replace('Version="24"', 'Version="23"')))

    def test_private_resources_rejected_without_printing_value(self):
        with self.assertRaisesRegex(ValueError, "private-firebase-resources-packaged"):
            audit.inspect_aar(self.aar(private=True))

    def test_cleartext_enabled_rejected(self):
        with self.assertRaisesRegex(ValueError, "cleartext-policy-enabled"):
            audit.inspect_aar(self.aar(manifest=MANIFEST.replace("<application>", '<application android:usesCleartextTraffic="true">')))

    def test_dependency_drift_rejected(self):
        gradle, exporter = self.root / "build.gradle.kts", self.root / "export.gd"
        gradle.write_text('implementation("group:module:1")', encoding="utf8")
        exporter.write_text('["group:module:1"]', encoding="utf8")
        self.assertEqual(audit.dependency_parity(gradle, exporter), ["group:module:1"])
        exporter.write_text('["group:module:2"]', encoding="utf8")
        with self.assertRaisesRegex(ValueError, "dependency-mismatch"):
            audit.dependency_parity(gradle, exporter)


if __name__ == "__main__":
    unittest.main()
