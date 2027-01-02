"""Ordinary source entry point; the historical ZIP supplies data, never executable code."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time
import zipfile

DATA = ('manifests.json', 'prior-authorization.json', 'accepted-image.tar')
BUNDLE_SHA = '63d8624d0debfb6c7db7c596f4117eb4c2c2145dc264cd3d0c468a627113d4e2'


def digest(stream):
    result = hashlib.sha256()
    for data in iter(lambda: stream.read(1024 * 1024), b''):
        result.update(data)
    return result.hexdigest()


def prepare(bundle, folder):
    """Extract only pinned data into a normal directory; Python cache files are irrelevant."""
    from qcore import require
    with bundle.open('rb') as stream:
        require(digest(stream) == BUNDLE_SHA, 'accepted-data-bundle-mismatch')
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not folder.is_symlink(), 'data-folder-symlink')
    with zipfile.ZipFile(bundle) as archive:
        manifest = json.loads(archive.read('archive-manifest.json'))['files']
        for name in DATA:
            target = folder / name
            require(not target.is_symlink(), 'data-file-symlink')
            if not target.exists():
                with tempfile.NamedTemporaryFile(dir=folder, delete=False) as dest:
                    temporary = Path(dest.name)
                    try:
                        with archive.open(name) as source:
                            shutil.copyfileobj(source, dest)
                        dest.flush(); os.fsync(dest.fileno())
                    except BaseException:
                        dest.close(); temporary.unlink(); raise
                try:
                    with temporary.open('rb') as stream:
                        require(digest(stream) == manifest[name], 'accepted-data-integrity')
                    os.replace(temporary, target)
                finally:
                    temporary.unlink(missing_ok=True)
                os.chmod(target, 0o600)
            with target.open('rb') as stream:
                require(digest(stream) == manifest[name], 'accepted-data-integrity')
    return folder


def export(ledger):
    from qcore import PACKAGE, stamp
    functional = bool(ledger.read('job1-pass'))
    cleanup = ledger.read('cleanup')
    result = {'package': PACKAGE, 'time': stamp(),
              'qualification': 'PASS' if functional and cleanup and cleanup['status'] == 'PASS' else 'NOT_PASS',
              'acceptance': 'READER_RECONCILIATION_REQUIRED',
              'r4': 'PREVIOUSLY_ACCEPTED', 'r5': 'PREVIOUSLY_ACCEPTED',
              'r6': 'PASS_SESSION_MARKER_HTTP_ONLY' if functional else 'NOT_PASS',
              'r3b': 'PASS' if functional else 'NOT_PASS',
              'job1': ledger.read('job1-pass'), 'cloudCleanup': cleanup,
              'failure': ledger.read('failure'), 'cumulativeAccessUpper': ledger.access_upper(),
              'priorCombinedForecastUsdPretax': '0.726745432', 'authorizedUsdPretax': '1.00',
              'actualBilling': 'UNKNOWN', 'hardInvoiceCap': False,
              'coldWarm': 'DEFERRED_NOT_MEASURED', 'containerReuse': 'NOT_MEASURED',
              'lifetimeRss': 'NOT_MEASURED', 'reader': 'LOCAL_CONTAINMENT_REQUIRED'}
    ledger.write('result', result)
    print(json.dumps({'result': result, 'evidenceDirectory': str(ledger.folder)}), flush=True)
    return result['qualification'] == 'PASS'


def execute(folder, auth, home):
    from qcore import Api, Stop, stamp
    from registry import Registry
    from registry_resume import select_registry_ledger
    from cloud_ops import preflight, manifests, deploy, http_checks, run_job
    from cleanup import cleanup
    ledger = select_registry_ledger(home, auth)
    api, docs = Api(ledger), manifests(folder, auth, auth['imageUri'])
    if ledger.read('launch'):
        cleanup(api, docs)
        return export(ledger)
    ledger.reserve('launch', {'start': auth['start'], 'deadline': auth['deadline']})
    started, stage = time.monotonic(), 'local-image-setup'
    try:
        registry = Registry(api, folder / 'accepted-image.tar')
        registry.prepare()
        stage = 'preflight'
        preflight(api)
        stage = 'docker-publication'
        registry.push()
        stage = 'runtime-binding'
        uri = deploy(api, docs)
        stage = 'private-http'
        http_checks(api, uri)
        stage = 'single-readonly-job'
        run_job(api)
        ledger.write('functional-pass', {'operatorElapsedMs': (time.monotonic()-started)*1000})
    except Exception as error:
        ledger.write('failure', {'status': 'STOP_NO_NEW_WORK', 'time': stamp(), 'stage': stage,
                                'code': str(error) if isinstance(error, Stop) else type(error).__name__})
    finally:
        cleanup(api, docs)
        passed = export(ledger)
    return passed


def inspect(home, auth):
    """Reconcile the original tree read-only; preparation neither reserves work nor enables access."""
    from qcore import Ledger, PACKAGE, require
    from health_resume import RUN, journal_history
    from registry_resume import verify_registry_stop
    root = home / ('.nospace-' + PACKAGE + '-state')
    require(root.is_dir() and not root.is_symlink(), 'actual-journal-required')
    ledger = Ledger(root, auth)
    history, upper = journal_history(ledger, auth['priorAuthorization'])
    require((root / RUN).is_dir(), 'actual-parent-journal-required')
    verify_registry_stop(Ledger(root / RUN, auth), auth)
    return {'status': 'PREPARED_NO_NEW_WORK', 'cumulativeAccessUpper': upper,
            'history': history, 'codeTransport': 'ordinary-versioned-files', 'newReservations': 0}


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle', type=Path, required=True)
    parser.add_argument('--owner', required=True, help='Already authorized owner account; no impersonation')
    parser.add_argument('--approved-window-start', required=True, help='Existing approval only; never auto-renewed')
    parser.add_argument('--data', type=Path, default=Path.home() / '.nospace-qualification-data')
    parser.add_argument('--execute', action='store_true', help='One launch; reentry is cleanup-only')
    args = parser.parse_args()
    os.environ['NOSPACE_QUAL_OWNER'] = args.owner
    from qcore import Stop
    from health_resume import authorization
    stage = 'data-setup'
    try:
        folder = prepare(args.bundle, args.data)
        auth = authorization(json.loads((folder/'prior-authorization.json').read_text()),
                             ['--approved-window-start', args.approved_window_start])
        stage = 'execution' if args.execute else 'journal-reconciliation'
        if args.execute:
            return 0 if execute(folder, auth, Path.home()) else 1
        else:
            print(json.dumps(inspect(Path.home(), auth)))
    except Exception as error:
        print(json.dumps({'status': 'STOP_NO_NEW_WORK', 'stage': stage,
                          'code': str(error) if isinstance(error, Stop) else type(error).__name__}))
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
