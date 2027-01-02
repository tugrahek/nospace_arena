"""Audit a local test-signed Android export; never build, install, sign or contact providers."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import struct
import subprocess
import xml.etree.ElementTree as ET
import zipfile
import os

ANDROID = "{http://schemas.android.com/apk/res/android}"
PACKAGE = "com.tugrahek.nospace"
PLUGIN = "com.tugrahek.nospace.auth.NoSpaceAccountPlugin"
REGISTRATIONS = {"NoSpaceAccount": PLUGIN,
                 "GodotGooglePlayBilling": "org.godotengine.plugin.googleplaybilling.GodotGooglePlayBilling",
                 **{name: "com.poingstudios.godot.admob.ads." + name for name in [
                     "PoingGodotAdMob", "PoingGodotAdMobRewardedAd", "PoingGodotAdMobUserMessagingPlatform",
                     "PoingGodotAdMobConsentInformation"]}}
JNI = {"initialize", "signIn", "signOut", "requestIdToken", "recovery", "paidSpend", "capturePaidSpend",
       "ensureGuest", "linkGoogle", "prepareRecovery", "confirmRecovery", "cancelRecovery", "requestIdentityIdToken"}
JNI_SIGNATURES = {name + "(JJ)V" for name in ["initialize", "signIn", "signOut", "ensureGuest", "linkGoogle",
                                            "prepareRecovery", "confirmRecovery", "cancelRecovery", "requestIdentityIdToken"]} | {
    "requestIdToken(JJZ)V", "recovery(JJLjava/lang/String;Ljava/lang/String;J[Ljava/lang/String;)V",
    "paidSpend(JJLjava/lang/String;Ljava/lang/String;J[Ljava/lang/String;)V",
    "capturePaidSpend(JLjava/lang/String;Ljava/lang/String;J)Ljava/lang/String;"}
DEPENDENCIES = {"com.google.firebase:firebase-auth:24.0.1", "androidx.credentials:credentials:1.6.0",
                "androidx.credentials:credentials-play-services-auth:1.6.0",
                "com.google.android.libraries.identity.googleid:googleid:1.1.1",
                "com.android.billingclient:billing-ktx:9.1.0", "com.google.android.libraries.ads.mobile.sdk:ads-mobile-sdk:1.4.0",
                "androidx.constraintlayout:constraintlayout:2.2.0"}


def require(condition: bool, code: str) -> None:
    """Raise a fixed audit diagnostic without forwarding tool output."""
    if not condition:
        raise ValueError(code)


def length(data: bytes, offset: int, wide: bool = False) -> tuple[int, int]:
    """Read an Android string-pool length, including its extended representation."""
    unit, flag = (2, 0x8000) if wide else (1, 0x80)
    value = int.from_bytes(data[offset:offset + unit], "little")
    offset += unit
    if value & flag:
        value = ((value & (flag - 1)) << (16 if wide else 8)) | int.from_bytes(data[offset:offset + unit], "little")
        offset += unit
    return value, offset


def string_pool(data: bytes, offset: int) -> list[str]:
    """Decode UTF-8 or UTF-16 strings from a binary XML string pool."""
    header = struct.unpack_from("<H", data, offset + 2)[0]
    count, _, flags, start = struct.unpack_from("<IIII", data, offset + 8)
    strings = []
    for index in range(count):
        at = offset + start + struct.unpack_from("<I", data, offset + header + index * 4)[0]
        size, at = length(data, at, not flags & 0x100)
        if flags & 0x100:
            size, at = length(data, at)
        strings.append(data[at:at + size * (1 if flags & 0x100 else 2)].decode("utf-8" if flags & 0x100 else "utf-16le"))
    return strings


def xml_element(data: bytes, at: int, strings: list[str]) -> ET.Element:
    """Decode one binary XML start element with typed Android attributes."""
    name = strings[struct.unpack_from("<I", data, at + 20)[0]]
    start, size, count = struct.unpack_from("<HHH", data, at + 24)
    element = ET.Element(name)
    for index in range(count):
        pos = at + 16 + start + size * index
        namespace, key, raw = struct.unpack_from("<III", data, pos)
        kind, value = data[pos + 15], struct.unpack_from("<I", data, pos + 16)[0]
        text = strings[raw] if raw != 0xffffffff else (
            strings[value] if kind == 3 else ("true" if value else "false") if kind == 0x12 else str(value))
        prefix = "{" + strings[namespace] + "}" if namespace != 0xffffffff else ""
        element.set(prefix + strings[key], text)
    return element


def binary_manifest(data: bytes) -> ET.Element:
    """Decode the APK's binary XML rather than trusting a separate manifest file."""
    require(data[:2] == b"\x03\x00", "invalid-binary-manifest")
    at, strings, stack, root = 8, [], [], None
    while at < len(data):
        kind, header, size = struct.unpack_from("<HHI", data, at)
        require(size >= header >= 8 and at + size <= len(data), "invalid-xml-chunk")
        if kind == 1:
            strings = string_pool(data, at)
        elif kind == 0x102:
            element = xml_element(data, at, strings)
            if stack:
                stack[-1].append(element)
            else:
                require(root is None, "multiple-manifest-roots")
                root = element
            stack.append(element)
        elif kind == 0x103:
            stack.pop()
        at += size
    require(root is not None and not stack, "incomplete-manifest")
    return root


def check_manifest(root: ET.Element, debug: bool) -> dict:
    """Enforce the accepted package, SDK, backup, networking and plugin boundary."""
    require(root.get("package") == PACKAGE, "package-identity-mismatch")
    sdk, app = root.find("uses-sdk"), root.find("application")
    require(sdk is not None and app is not None, "missing-sdk-or-application")
    require(sdk.get(ANDROID + "minSdkVersion") == "24" and sdk.get(ANDROID + "targetSdkVersion") == "36", "sdk-drift")
    require(root.get(ANDROID + "versionCode") == "1" and root.get(ANDROID + "versionName") == "0.1.0", "version-drift")
    require(app.get(ANDROID + "debuggable", "false") == str(debug).lower(), "debuggable-drift")
    require(app.get(ANDROID + "allowBackup") == "false", "backup-enabled")
    require(app.get(ANDROID + "usesCleartextTraffic", "false") == "false", "cleartext-enabled")
    for name, implementation in REGISTRATIONS.items():
        registrations = [e.get(ANDROID + "value") for e in app.findall("meta-data")
                         if e.get(ANDROID + "name") == "org.godotengine.plugin.v2." + name]
        require(registrations == [implementation], "native-plugin-registration-drift")
    permissions = sorted(e.get(ANDROID + "name") for e in root.findall("uses-permission"))
    require({"android.permission.INTERNET", "android.permission.ACCESS_NETWORK_STATE", "com.android.vending.BILLING"} <= set(permissions), "missing-runtime-permission")
    ads = [e.get(ANDROID + "value") for e in app.findall("meta-data")
           if e.get(ANDROID + "name") == "com.google.android.gms.ads.APPLICATION_ID"]
    require(ads == ["ca-app-pub-3940256099942544~3347511713"], "non-test-ad-identity")
    return {"package": PACKAGE, "sdk": "24/36", "debuggable": debug, "allowBackup": False,
            "permissions": permissions, "plugins": REGISTRATIONS, "testAdsOnly": True}


def uleb(data: bytes, at: int) -> tuple[int, int]:
    """Read a bounded DEX unsigned LEB128 value."""
    value = 0
    for shift in range(0, 35, 7):
        byte = data[at]
        at += 1
        value |= (byte & 127) << shift
        if not byte & 128:
            return value, at
    raise ValueError("invalid-dex-leb128")


def dex_interface(data: bytes) -> tuple[set[str], set[str]]:
    """Read defined DEX classes and account-plugin method IDs, not raw string hits."""
    require(data.startswith(b"dex\n"), "invalid-dex")
    count, offset = struct.unpack_from("<II", data, 56)
    strings = []
    for index in range(count):
        pos = struct.unpack_from("<I", data, offset + index * 4)[0]
        _, pos = uleb(data, pos)
        strings.append(data[pos:data.index(b"\x00", pos)].decode("utf-8", errors="replace"))
    count, offset = struct.unpack_from("<II", data, 64)
    types = [strings[struct.unpack_from("<I", data, offset + index * 4)[0]] for index in range(count)]
    count, offset = struct.unpack_from("<II", data, 72)
    prototypes = [dex_prototype(data, offset + index * 12, types) for index in range(count)]
    count, offset = struct.unpack_from("<II", data, 96)
    classes = {types[struct.unpack_from("<I", data, offset + index * 32)[0]] for index in range(count)}
    count, offset = struct.unpack_from("<II", data, 88)
    methods = set()
    for index in range(count):
        owner, prototype, name = struct.unpack_from("<HHI", data, offset + index * 8)
        if types[owner] == "L" + PLUGIN.replace(".", "/") + ";":
            methods.add(strings[name] + prototypes[prototype])
    return classes, methods


def dex_prototype(data: bytes, at: int, types: list[str]) -> str:
    """Decode a method descriptor so stale overloads cannot satisfy a JNI-name check."""
    _, result, parameters = struct.unpack_from("<III", data, at)
    arguments = ""
    if parameters:
        count = struct.unpack_from("<I", data, parameters)[0]
        arguments = "".join(types[struct.unpack_from("<H", data, parameters + 4 + index * 2)[0]] for index in range(count))
    return "(" + arguments + ")" + types[result]


def elf_segments(data: bytes) -> list[dict]:
    """Require arm64 ELF64 LOAD alignment and offset/address congruence for 16 KB."""
    require(data[:6] == b"\x7fELF\x02\x01" and struct.unpack_from("<H", data, 18)[0] == 183, "invalid-arm64-elf")
    offset = struct.unpack_from("<Q", data, 32)[0]
    size, count = struct.unpack_from("<HH", data, 54)
    segments = []
    for index in range(count):
        at = offset + size * index
        if struct.unpack_from("<I", data, at)[0] != 1:
            continue
        position, address = struct.unpack_from("<QQ", data, at + 8)
        alignment = struct.unpack_from("<Q", data, at + 48)[0]
        require(alignment >= 16384 and (address - position) % 16384 == 0, "elf-16k-alignment-failed")
        segments.append({"alignment": alignment, "offset": position, "address": address})
    require(bool(segments), "missing-elf-load-segments")
    return segments


def proto_fields(data: bytes) -> list[tuple[int, object]]:
    """Read bounded protobuf wire fields for the AGP library metadata inventory."""
    fields, at = [], 0
    while at < len(data):
        tag, at = uleb(data, at)
        kind, number = tag & 7, tag >> 3
        require(number > 0, "invalid-library-metadata")
        if kind == 2:
            size, at = uleb(data, at)
            require(at + size <= len(data), "truncated-library-metadata")
            fields.append((number, data[at:at + size]))
            at += size
        elif kind == 0:
            value, at = uleb(data, at)
            fields.append((number, value))
        elif kind in (1, 5):
            at += 8 if kind == 1 else 4
            require(at <= len(data), "truncated-library-metadata")
        else:
            raise ValueError("unsupported-library-metadata")
    return fields


def bundle_dependencies(data: bytes) -> list[str]:
    """Inventory selected Maven coordinates embedded in the actual AGP bundle metadata."""
    coordinates = set()
    for number, library in proto_fields(data):
        if number != 1:
            continue
        for kind, identifier in proto_fields(library):
            if kind != 1:
                continue
            fields = dict(proto_fields(identifier))
            if all(isinstance(fields.get(key), bytes) for key in (1, 2, 5)):
                coordinates.add(":".join(fields[key].decode("utf-8") for key in (1, 2, 5)))
    require(DEPENDENCIES <= coordinates, "bundle-dependency-identity-drift")
    return sorted(coordinates)


def runtime_assets(names: list[str], bundle: bool) -> str:
    """Accept a complete base or Godot install-time asset module, never ambiguous roots."""
    candidates = ["base", "assetPackInstallTime"] if bundle else [""]
    roots = [name for name in candidates if (name + "/" if name else "") + "assets/project.binary" in names]
    require(len(roots) == 1, "missing-or-ambiguous-runtime-assets")
    prefix = (roots[0] + "/" if roots[0] else "") + "assets/"
    for name in ["scripts/monetization/backend_api_client.gdc", "scripts/monetization/purchase_service.gdc"]:
        require(prefix + name in names, "missing-runtime-asset")
    return roots[0]


def check_asset_delivery(root: ET.Element) -> None:
    """Require the Godot asset pack to be fused and available at installation time."""
    dist = "{http://schemas.android.com/apk/distribution}"
    module = root.find(dist + "module")
    require(root.get("package") == PACKAGE and root.get("split") == "assetPackInstallTime", "asset-module-identity-drift")
    require(module is not None and module.get(dist + "type") == "asset-pack", "invalid-asset-module")
    require(module.find(dist + "delivery/" + dist + "install-time") is not None, "assets-not-install-time")
    fusing = module.find(dist + "fusing")
    require(fusing is not None and fusing.get(dist + "include") == "true", "asset-fusing-disabled")


def archive_content(archive: zipfile.ZipFile, bundle: bool) -> dict:
    """Inspect runtime assets, DEX definitions, private resources and every native ELF."""
    names, classes, methods, libraries = archive.namelist(), set(), set(), []
    require(len(names) == len(set(names)), "duplicate-archive-entry")
    require(not any(re.search(r"(^|/)(test|gut|docs|tools|node_modules)/|\.(keystore|jks)$", n, re.I) for n in names), "private-or-development-asset")
    prefix = "base/" if bundle else ""
    module = runtime_assets(names, bundle)
    resource = archive.read("base/resources.pb" if bundle else "resources.arsc")
    for name in ["nospace_firebase_", "nospace_web_client_id"]:
        require(name.encode() not in resource and name.encode("utf-16le") not in resource, "private-firebase-resource")
    for name in names:
        if re.fullmatch(("base/dex/" if bundle else "") + r"classes\d*\.dex", name):
            found, jni = dex_interface(archive.read(name))
            classes.update(found)
            methods.update(jni)
        if name.endswith(".so"):
            require(name.startswith(prefix + "lib/arm64-v8a/"), "unexpected-native-abi")
            data = archive.read(name)
            libraries.append({"name": name, "sha256": hashlib.sha256(data).hexdigest(), "segments": elf_segments(data)})
    required = {"L" + name.replace(".", "/") + ";" for name in REGISTRATIONS.values()} | {
        "Lcom/google/firebase/auth/FirebaseAuth;", "Lcom/android/billingclient/api/BillingClient;"}
    require(required <= classes and JNI_SIGNATURES <= methods, "missing-dex-runtime-interface")
    require({Path(n["name"]).name for n in libraries} == {"libgodot_android.so", "libc++_shared.so"}, "native-library-set-drift")
    result = {"dexClasses": len(classes), "requiredJniNames": sorted(JNI), "requiredJniSignatures": sorted(JNI_SIGNATURES), "nativeLibraries": libraries,
              "runtimeAssetModule": module, "developmentAssets": False, "privateFirebaseResources": False}
    if bundle:
        result["embeddedMavenInventory"] = bundle_dependencies(archive.read("BUNDLE-METADATA/com.android.tools.build.libraries/dependencies.pb"))
    return result


def dependency_report(text: str) -> list[str]:
    """Reject unresolved or substituted direct runtime dependencies in an offline Gradle report."""
    require("FAILED" not in text and "RuntimeClasspath" in text, "invalid-dependency-report")
    for coordinate in DEPENDENCIES:
        lines = [line for line in text.splitlines() if coordinate in line]
        require(bool(lines) and all(" -> " not in line for line in lines), "runtime-dependency-drift")
    return sorted(DEPENDENCIES)


def tool(args: list[str], environment: dict | None = None) -> str:
    """Capture tool output; callers expose only fixed diagnostic codes."""
    result = subprocess.run(args, capture_output=True, env=environment, timeout=120, check=False)
    require(result.returncode == 0, "artifact-tool-rejected")
    return result.stdout.decode("utf-8", errors="replace")


def signing(args: argparse.Namespace) -> dict:
    """Verify existing signatures against an independently selected test-certificate pin."""
    pin = args.cert_sha256.replace(":", "").lower()
    require(bool(re.fullmatch(r"[0-9a-f]{64}", pin)) and len(set(pin)) > 1, "invalid-certificate-pin")
    java = str(args.java_home / "bin/java.exe")
    if args.kind == "apk":
        text = tool([java, "-jar", str(args.build_tools / "lib/apksigner.jar"), "verify", "--verbose", "--print-certs", str(args.artifact)])
        actual = re.findall(r"Signer #\d+ certificate SHA-256 digest: ([0-9a-fA-F]+)", text)
        require(actual == [pin] and "Verified using v2 scheme (APK Signature Scheme v2): true" in text, "apk-signature-identity-mismatch")
        tool([str(args.build_tools / "zipalign.exe"), "-c", "-P", "16", "4", str(args.artifact)])
    else:
        environment = dict(os.environ)
        environment["GODOT_ANDROID_KEYSTORE_RELEASE_PASSWORD"] = "verification-only-no-key-access"
        environment["NOSPACE_UPLOAD_CERT_SHA256"] = pin
        text = tool([java, str(Path(__file__).with_name("UploadKeyPreflight.java")), "verify", str(args.artifact)], environment)
        require(text.strip() == "VERIFIED", "aab-payload-signature-mismatch")
    return {"certificateSha256": pin, "verified": True, "purpose": "local-test-only-not-upload-acceptance"}


def main() -> None:
    """Print a deterministic audit summary; child tools never sign or install anything."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--artifact", type=Path, required=True)
    parser.add_argument("--kind", choices=["apk", "aab"], required=True)
    parser.add_argument("--java-home", type=Path, required=True)
    parser.add_argument("--build-tools", type=Path, required=True)
    parser.add_argument("--bundletool-args-file", type=Path, required=True)
    parser.add_argument("--dependencies", type=Path, required=True)
    parser.add_argument("--cert-sha256", required=True)
    args = parser.parse_args()
    bundle = args.kind == "aab"
    with zipfile.ZipFile(args.artifact) as archive:
        content = archive_content(archive, bundle)
        if bundle:
            command = [str(args.java_home / "bin/java.exe"), "@" + str(args.bundletool_args_file), "dump"]
            manifest = ET.fromstring(tool(command + ["manifest", "--bundle=" + str(args.artifact)]))
            require("PAGE_ALIGNMENT_16K" in tool(command + ["config", "--bundle=" + str(args.artifact)]), "bundle-16k-config-mismatch")
            if content["runtimeAssetModule"] == "assetPackInstallTime":
                check_asset_delivery(ET.fromstring(tool(command + ["manifest", "--bundle=" + str(args.artifact), "--module=assetPackInstallTime"])))
        else:
            manifest = binary_manifest(archive.read("AndroidManifest.xml"))
    result = {"sha256": hashlib.sha256(args.artifact.read_bytes()).hexdigest(), "kind": args.kind,
              "manifest": check_manifest(manifest, not bundle), "content": content,
              "dependencies": dependency_report(args.dependencies.read_text(encoding="utf-8-sig")), "signing": signing(args),
              "limits": "Static local test artifact only; no physical-device, account/provider, production or P4 acceptance."}
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"audit": "FAIL", "code": str(error) if isinstance(error, ValueError) else "audit-check-failed"}))
        raise SystemExit(2)
