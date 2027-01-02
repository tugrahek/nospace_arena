"""Offline static AAR/manifest/JNI audit; not device, bytecode-equivalence or signing acceptance."""

from __future__ import annotations

import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import xml.etree.ElementTree as ET
import zipfile

ANDROID = "{http://schemas.android.com/apk/res/android}"
PACKAGE = "com/tugrahek/nospace/auth/"
REQUIRED_CLASSES = (
    "NoSpaceAccountPlugin", "SessionController", "RecoveryPluginController",
    "PurchaseRecoveryStore", "PaidSpendPluginController", "PaidSpendJournal",
)
REQUIRED_JNI = (
    "initialize", "signIn", "signOut", "requestIdToken", "recovery", "paidSpend", "capturePaidSpend",
    "ensureGuest", "linkGoogle", "prepareRecovery", "confirmRecovery", "cancelRecovery", "requestIdentityIdToken",
)


def inspect_aar(filename: Path) -> dict:
    """Reject stale plugin interfaces, missing manifest registration and packaged private configuration."""
    with zipfile.ZipFile(filename) as archive:
        manifest = ET.fromstring(archive.read("AndroidManifest.xml"))
        registration = [e for e in manifest.findall("application/meta-data")
                        if e.get(ANDROID + "name") == "org.godotengine.plugin.v2.NoSpaceAccount"]
        if len(registration) != 1 or registration[0].get(ANDROID + "value") != "com.tugrahek.nospace.auth.NoSpaceAccountPlugin":
            raise ValueError("invalid-plugin-registration")
        sdk = manifest.find("uses-sdk")
        if sdk is None or sdk.get(ANDROID + "minSdkVersion") != "24":
            raise ValueError("invalid-minimum-sdk")
        if manifest.find("application").get(ANDROID + "usesCleartextTraffic") == "true":
            raise ValueError("cleartext-policy-enabled")
        for name in archive.namelist():
            if name.startswith("res/values") and name.endswith(".xml"):
                values = ET.fromstring(archive.read(name))
                if any(e.get("name", "").startswith("nospace_firebase_") or
                       e.get("name") == "nospace_web_client_id" for e in values):
                    raise ValueError("private-firebase-resources-packaged")
        with zipfile.ZipFile(io.BytesIO(archive.read("classes.jar"))) as classes:
            required = [PACKAGE + name + ".class" for name in REQUIRED_CLASSES]
            if any(name not in classes.namelist() for name in required):
                raise ValueError("missing-native-class")
            plugin = classes.read(PACKAGE + "NoSpaceAccountPlugin.class")
            if any(name.encode("ascii") not in plugin for name in REQUIRED_JNI):
                raise ValueError("missing-jni-interface")
    return {"sha256": hashlib.sha256(filename.read_bytes()).hexdigest(),
            "minimumSdk": 24, "requiredClasses": len(REQUIRED_CLASSES), "requiredJniNames": len(REQUIRED_JNI),
            "privateFirebaseResources": False, "staticAudit": "PASS"}


def dependency_parity(gradle: Path, exporter: Path) -> list[str]:
    """Require exact Maven implementation/exporter parity without executing Gradle or a provider."""
    native = re.findall(r'implementation\("([^"\n]+)"\)', gradle.read_text(encoding="utf-8-sig"))
    exported = re.findall(r'"([a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+)"', exporter.read_text(encoding="utf-8-sig"))
    if not native or len(native) != len(set(native)) or sorted(native) != sorted(exported):
        raise ValueError("native-exporter-dependency-mismatch")
    return sorted(native)


def main() -> None:
    """Inspect explicitly selected local artifacts; never build, stage, install, download or delete."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--aar", type=Path, action="append", required=True)
    parser.add_argument("--gradle", type=Path, required=True)
    parser.add_argument("--exporter", type=Path, required=True)
    args = parser.parse_args()
    result = {"artifacts": [inspect_aar(p) for p in args.aar],
              "dependencies": dependency_parity(args.gradle, args.exporter),
              "limits": "Static AAR presence/parity only; no current APK/AAB, signing, device, provider or source-bytecode equivalence claim."}
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
