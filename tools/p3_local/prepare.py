"""Prepare an isolated test APK project from an accepted offline Android workspace.

Usage: python tools/p3_local/prepare.py BASELINE OUTPUT [PUBLIC_CERT]
No tool installation, native rebuild, credentials, private Firebase resources or cloud calls.
Without PUBLIC_CERT, OpenSSL creates a local development key/certificate in OUTPUT/tls.
Start the API with: node backend/tools/p3_local.mjs OUTPUT/tls/local-key.pem OUTPUT/tls/local-ca.crt
For a USB Android device: adb reverse tcp:18443 tcp:18443
"""
from pathlib import Path
import json
import shutil
import subprocess
import sys


def prepare(baseline, output, cert=None):
    """Create a new synthetic project without mutating accepted inputs."""
    baseline, output = Path(baseline), Path(output)
    if output.exists():
        raise ValueError("Output must be new; accepted workspaces are never overwritten")
    source = baseline / "project"
    project = output / "project"
    project.mkdir(parents=True)
    cert = Path(cert) if cert else create_certificate(output)
    copy_project(source, project)
    configure_project(project, cert)
    for name in ("logs", "artifacts"):
        (output / name).mkdir()
    prep = json.loads((baseline / "preparation.json").read_text())
    (output / "preparation.json").write_text(json.dumps({key: prep[key] for key in
                                             ("godot", "java", "gradle", "sdk")}, indent=2))
    print(json.dumps({"project": str(project), "syntheticOnly": True, "cloudCalls": 0}))


def create_certificate(output):
    """Create development TLS material outside the exportable project."""
    tls = output / "tls"
    tls.mkdir()
    openssl = shutil.which("openssl") or "C:/Program Files/Git/usr/bin/openssl.exe"
    cert = tls / "local-ca.crt"
    subprocess.run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "365",
                    "-keyout", str(tls / "local-key.pem"), "-out", str(cert),
                    "-config", str(Path(__file__).with_name("local_tls.cnf"))],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return cert


def copy_project(source, project):
    """Copy the accepted runtime/template while excluding generated build outputs."""
    for name in ("addons", "assets", "config", "locale", "resources", "scenes", "scripts", "theme"):
        shutil.copytree(source / name, project / name)
    for name in ("project.godot", "default_bus_layout.tres", "export_presets.cfg"):
        shutil.copy2(source / name, project / name)
    shutil.copytree(source / "android/build", project / "android/build",
                    ignore=shutil.ignore_patterns(".gradle", "build"))
    shutil.copy2(source / "android/.build_version", project / "android/.build_version")
    (project / "android/.gdignore").touch()
    # Reuse imported assets; the editor refreshes only new scripts and the development scene.
    shutil.copytree(source / ".godot/imported", project / ".godot/imported")


def configure_project(project, cert):
    """Select the isolated identity, entry scene and public development CA."""
    development = project / "development"
    development.mkdir()
    for file in Path(__file__).parent.iterdir():
        if file.suffix in (".gd", ".tscn"):
            shutil.copy2(file, development / file.name)
    shutil.copy2(cert, development / "local-ca.crt")
    cfg = project / "project.godot"
    cfg.write_text(cfg.read_text().replace('run/main_scene="res://scenes/main/MainMenu.tscn"',
                   'run/main_scene="res://development/LocalBackend.tscn"'))
    presets = project / "export_presets.cfg"
    text = presets.read_text().replace('package/unique_name="com.tugrahek.nospace"',
                                      'package/unique_name="com.tugrahek.nospace.p3local"')
    text = text.replace('package/name=""', 'package/name="NoSpace P3 Local"')
    text = text.replace('include_filter=""', 'include_filter="development/*.crt"')
    text = text.replace('exclude_filter="test/*', 'exclude_filter="development/smoke.gd,test/*')
    presets.write_text(text)


if __name__ == "__main__":
    prepare(*sys.argv[1:])
