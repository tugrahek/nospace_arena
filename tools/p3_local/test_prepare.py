"""Regression for the complete isolated export setup, including template identity."""
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
import json
import tempfile
import unittest
from prepare import prepare


class PrepareTests(unittest.TestCase):
    def test_accepted_template_is_complete_and_private_material_is_not_copied(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            baseline = root / "baseline"
            source = baseline / "project"
            for name in ("addons", "assets", "config", "locale", "resources", "scenes", "scripts",
                         "theme", "android/build/build", ".godot/imported"):
                (source / name).mkdir(parents=True)
            (source / "android/.build_version").write_text("4.6.3.stable")
            (source / "android/build/build/stale.apk").write_bytes(b"old output")
            (source / "project.godot").write_text('run/main_scene="res://scenes/main/MainMenu.tscn"')
            (source / "export_presets.cfg").write_text('package/unique_name="com.tugrahek.nospace"\n'
                'package/name=""\ninclude_filter=""\nexclude_filter="test/*"')
            (source / "default_bus_layout.tres").write_text("fixture")
            (source / "private-key.pem").write_text("must never be copied")
            (baseline / "preparation.json").write_text(json.dumps(dict.fromkeys(
                ("godot", "java", "gradle", "sdk"), "existing-offline-tool")))
            cert = root / "public.crt"
            cert.write_text("public fixture")
            output = root / "isolated"
            with redirect_stdout(StringIO()):
                prepare(baseline, output, cert)
            project = output / "project"
            self.assertEqual((project / "android/.build_version").read_text(), "4.6.3.stable")
            self.assertFalse((project / "android/build/build").exists())
            self.assertFalse((project / "private-key.pem").exists())
            self.assertEqual((project / "development/local-ca.crt").read_text(), "public fixture")
            self.assertIn('com.tugrahek.nospace.p3local', (project / "export_presets.cfg").read_text())
            self.assertIn('res://development/LocalBackend.tscn', (project / "project.godot").read_text())
            self.assertIn('res://scenes/main/MainMenu.tscn', (source / "project.godot").read_text())
            with self.assertRaises(ValueError):
                prepare(baseline, output, cert)


if __name__ == "__main__":
    unittest.main()
