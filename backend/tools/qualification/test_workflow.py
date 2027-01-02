"""Offline regression coverage for the ordinary-file entry point and standard Docker transport."""
import datetime as dt
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch
import zipfile
import contain
import run
from registry import Registry
from registry_resume import select_registry_ledger
from qcore import IMAGE, IMAGE_URI, PACKAGE, VERSION, Ledger, Stop

HERE = Path(__file__).resolve().parent


def authorization():
    now = dt.datetime.now(dt.timezone.utc)
    prior = {'priorConservativeUpper': 11, 'cumulativeSecretAccessLimit': 13}
    return {**prior, 'start': (now-dt.timedelta(minutes=1)).isoformat(),
            'deadline': (now+dt.timedelta(hours=3)).isoformat(), 'priorAuthorization': prior}


def history(home, auth):
    root = Ledger(home / ('.nospace-' + PACKAGE + '-state'), auth)
    binding = {**{k: auth[k] for k in ('start', 'deadline')}, 'image': IMAGE}
    root.write('health-75a2dcc-resume', binding)
    parent = Ledger(root.folder / 'health-75a2dcc', auth)
    parent.write('launch', binding)
    failure = {'status': 'STOP_NO_NEW_WORK', 'code': 'registry-upload-target', 'time': auth['start']}
    cleanup = {'status': 'PASS', 'errors': []}
    records = {'failure': failure, 'cleanup': cleanup,
               'result': {'package': PACKAGE, 'qualification': 'NOT_PASS', 'r6': 'NOT_PASS',
                          'r3b': 'NOT_PASS', 'cumulativeAccessUpper': 11, 'failure': failure,
                          'cloudCleanup': cleanup},
               'secret-contained': {'version': VERSION, 'state': 'DISABLED'},
               'artifact-push': {'root': IMAGE, 'versions': [IMAGE]},
               'artifact-deleted': {'versions': [IMAGE]}, 'registry-baseline': {'images': []}}
    for key, value in records.items():
        parent.write(key, value)
    legacy = Ledger(root.folder / 'window2/manifest1/linux/httpfix', auth)
    legacy.write('failure', {'code': 'unexpected-http-1', 'time': '2000-01-01T00:00:00Z'})
    return root, parent


class Workflow(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.home = Path(self.temp.name)
        self.auth = authorization()
        self.tools = patch('registry.shutil.which', return_value='/fixture/tool')
        self.tools.start()

    def tearDown(self):
        self.tools.stop()
        self.temp.cleanup()

    def test_fresh_process_setup_twice_accepts_cache_without_executing_zip_code(self):
        """Representative bundle: deliberately contains poisonous retired launcher code."""
        bundle, dest = self.home/'data.zip', self.home/'data'
        data = {name: b'{}' for name in run.DATA}
        with zipfile.ZipFile(bundle, 'w') as archive:
            for name, value in data.items():
                archive.writestr(name, value)
            archive.writestr('__main__.py', 'raise RuntimeError("must-never-execute")')
            archive.writestr('archive-manifest.json', json.dumps({'files': {
                k: hashlib.sha256(v).hexdigest() for k, v in data.items()}}))
        sha = hashlib.sha256(bundle.read_bytes()).hexdigest()
        code = ('import run,sys;from pathlib import Path;run.BUNDLE_SHA=sys.argv[3];'
                'run.prepare(Path(sys.argv[1]),Path(sys.argv[2]));print("SETUP_PASS")')
        for _ in range(2):
            dest.mkdir(exist_ok=True)
            (dest/'__pycache__').mkdir(exist_ok=True)
            (dest/'unrelated.txt').write_text('preserve')
            result = subprocess.run([sys.executable, '-c', code, str(bundle), str(dest), sha],
                                    cwd=HERE, capture_output=True, text=True, timeout=15)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), 'SETUP_PASS')
        self.assertEqual((dest/'unrelated.txt').read_text(), 'preserve')
        self.assertFalse((dest/'__main__.py').exists())

    def registry(self, remote=None):
        ledger = Ledger(self.home/'state', self.auth)
        registry = Registry.__new__(Registry)
        registry.ledger, registry.image_tar, registry.config_digest = ledger, self.home/'image.tar', 'sha256:fixture'
        registry.api = types.SimpleNamespace(pages=unittest.mock.Mock(side_effect=[[], remote or [
            {'uri': IMAGE_URI+'@'+IMAGE}]]))
        return registry

    def test_docker_helper_is_ephemeral_and_push_binds_exact_digest(self):
        registry, calls, folders = self.registry(), [], []
        def docker(folder, *args):
            folders.append(Path(folder)); calls.append(args)
            config = json.loads((Path(folder)/'config.json').read_text())
            self.assertEqual(set(config), {'credHelpers'})
            return json.dumps([{'Id': registry.config_digest}]) if args[0] == 'image' else ''
        with patch('registry.docker', side_effect=docker):
            self.assertEqual(registry.push(), IMAGE_URI+'@'+IMAGE)
        self.assertEqual([c[0] for c in calls], ['load', 'image', 'tag', 'push'])
        self.assertTrue(all(not folder.exists() for folder in folders))
        self.assertEqual(registry.ledger.read('artifact-push')['versions'], [IMAGE])

    def test_ambiguous_push_is_not_replayed(self):
        registry, pushes = self.registry(), []
        registry.api.pages.side_effect = None; registry.api.pages.return_value = []
        def docker(folder, *args):
            if args[0] == 'push':
                pushes.append(args); raise Stop('docker-push-failed-no-replay')
            return json.dumps([{'Id': registry.config_digest}]) if args[0] == 'image' else ''
        with patch('registry.docker', side_effect=docker):
            with self.assertRaises(Stop): registry.push()
            with self.assertRaises(FileExistsError): registry.push()
        self.assertEqual(len(pushes), 1)
        self.assertIsNone(registry.ledger.read('artifact-bound'))

    def test_docker_digest_conversion_stops_before_deployment(self):
        registry = self.registry([{'uri': IMAGE_URI+'@sha256:wrong'}])
        with patch('registry.docker', return_value=json.dumps([{'Id': registry.config_digest}])):
            with self.assertRaisesRegex(Stop, 'remote-root-mismatch'): registry.push()

    def test_actual_failure_schema_history_counters_and_cleanup_reentry(self):
        root, parent = history(self.home, self.auth)
        root.write('older-bound', {'cumulativeAccessUpper': 12})
        before = {p: p.read_bytes() for p in root.folder.rglob('*.json')}
        child = select_registry_ledger(self.home, self.auth)
        child.reserve('launch'); child.slot(1)
        self.assertEqual(child.access_upper(), 13)
        self.assertEqual(select_registry_ledger(self.home, self.auth).folder, child.folder)
        with self.assertRaises((Stop, FileExistsError)): child.slot(1)
        with self.assertRaises(Stop): child.slot(2)
        self.assertEqual(before, {p: p.read_bytes() for p in before})

    def test_unreconciled_old_job_and_incomplete_cleanup_stop_new_launch(self):
        root, parent = history(self.home, self.auth)
        parent.write('cleanup', {'status': 'INCOMPLETE'})
        with self.assertRaises(Stop): select_registry_ledger(self.home, self.auth)
        parent.write('cleanup', parent.read('result')['cloudCleanup'])
        root.write('job1-reservation', {'cumulativeUpper': 12})
        with self.assertRaises(Stop): select_registry_ledger(self.home, self.auth)

    def test_cloud_containment_disables_only_if_enabled_and_preserves_counters(self):
        root, _ = history(self.home, self.auth)
        root.write('counter', {'nested': {'cumulativeUpper': 12}})
        for initial in ('ENABLED', 'DISABLED'):
            state, calls = [initial], []
            def cli(*args):
                calls.append(args)
                if args[:2] == ('auth', 'list'): return 'owner@example.invalid'
                if args[0] == 'config': return '(unset)'
                if args[:3] == ('secrets', 'versions', 'describe'): return state[0]
                if args[:3] == ('secrets', 'versions', 'disable'): state[0] = 'DISABLED'; return ''
                if args[0] == 'artifacts': return '[]'
                return json.dumps([{'metadata': {'name': 'unrelated'}}])
            before = {p: p.read_bytes() for p in root.folder.rglob('*.json')}
            result = contain.checkpoint('owner@example.invalid', cli, root.folder)
            self.assertEqual(result['status'], 'CLOUD_CONTAINMENT_PASS')
            self.assertEqual(result['cumulativeAccessUpper'], 12)
            self.assertEqual(sum(c[:3] == ('secrets', 'versions', 'disable') for c in calls), initial == 'ENABLED')
            self.assertFalse(any('access' in c for c in calls))
            self.assertEqual(before, {p: p.read_bytes() for p in before})

    def test_containment_reports_existing_target_without_adopting_or_deleting_it(self):
        root, _ = history(self.home, self.auth)
        def cli(*args):
            if args[0] == 'auth': return 'owner@example.invalid'
            if args[0] == 'config': return '(unset)'
            if args[0] == 'secrets': return 'DISABLED'
            if args[0] == 'artifacts': return '[]'
            return json.dumps([{'name': 'projects/example/locations/example/services/nospace-qual-arena'}])
        result = contain.checkpoint('owner@example.invalid', cli, root.folder)
        self.assertEqual(result['status'], 'RECONCILIATION_REQUIRED')
        self.assertEqual(result['newJobs'], 0)

    def test_interrupted_data_copy_does_not_leave_a_blocking_target(self):
        bundle, dest = self.home/'data.zip', self.home/'data'
        data = {name: b'{}' for name in run.DATA}
        with zipfile.ZipFile(bundle, 'w') as archive:
            for name, value in data.items(): archive.writestr(name, value)
            archive.writestr('archive-manifest.json', json.dumps({'files': {
                k: hashlib.sha256(v).hexdigest() for k, v in data.items()}}))
        with patch('run.BUNDLE_SHA', hashlib.sha256(bundle.read_bytes()).hexdigest()):
            with patch('run.shutil.copyfileobj', side_effect=OSError('fixture interrupted copy')):
                with self.assertRaises(OSError): run.prepare(bundle, dest)
            self.assertEqual(list(dest.iterdir()), [])
            run.prepare(bundle, dest)
        self.assertTrue(all((dest/name).exists() for name in run.DATA))

    def test_containment_wrong_identity_or_impersonation_stops_before_mutations(self):
        for account, impersonation in [('other@example.invalid', '(unset)'),
                                       ('owner@example.invalid', 'runtime@example.invalid')]:
            calls = []
            def cli(*args):
                calls.append(args)
                return account if args[0] == 'auth' else impersonation
            with self.assertRaises(RuntimeError):
                contain.checkpoint('owner@example.invalid', cli, self.home)
            self.assertFalse(any(c[0] == 'secrets' for c in calls))


if __name__ == '__main__':
    unittest.main(verbosity=2)
