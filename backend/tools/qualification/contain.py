"""Standalone cloud containment checkpoint. No deployment, image push, LOGIN or secret payload API."""
import argparse
import json
from pathlib import Path
import subprocess

PROJECT = 'nospace-stg-arena'
REGION = 'europe-west3'
COUNTERS = {'cumulativeAccessUpper', 'cumulativeUpper', 'priorCumulativeUpper', 'priorConservativeUpper'}


def upper(value):
    if isinstance(value, dict):
        return max([0] + [v if k in COUNTERS and type(v) is int else upper(v) for k, v in value.items()])
    if isinstance(value, list):
        return max([0] + [upper(v) for v in value])
    return 0


def target_state(invoke):
    present = []
    for kind, target in (('services', 'nospace-qual-arena'), ('jobs', 'nospace-qual-arena-probe')):
        rows = json.loads(invoke('run', kind, 'list', '--project=' + PROJECT,
                                 '--region=' + REGION, '--format=json'))
        for row in rows:
            name = row.get('metadata', {}).get('name') or row.get('name', '')
            if name.split('/')[-1] == target:
                present.append({'kind': kind, 'name': target})
    images = json.loads(invoke('artifacts', 'docker', 'images', 'list',
                              REGION+'-docker.pkg.dev/'+PROJECT+'/qualification',
                              '--project='+PROJECT, '--format=json'))
    return present, len(images)


def checkpoint(owner, invoke, journals):
    """Disable only the pinned version; preserve journals and inspect exact qualification targets."""
    if invoke('auth', 'list', '--filter=status:ACTIVE', '--format=value(account)') != owner:
        raise RuntimeError('owner-account-mismatch')
    if invoke('config', 'get-value', 'auth/impersonate_service_account') not in ('', '(unset)'):
        raise RuntimeError('impersonation-forbidden')
    secret = ('1', '--secret=neon-reader', '--project=' + PROJECT)
    state = invoke('secrets', 'versions', 'describe', *secret, '--format=value(state)')
    if state not in ('ENABLED', 'DISABLED'):
        raise RuntimeError('unexpected-secret-state')
    if state == 'ENABLED':
        invoke('secrets', 'versions', 'disable', *secret)
    if invoke('secrets', 'versions', 'describe', *secret, '--format=value(state)') != 'DISABLED':
        raise RuntimeError('secret-not-disabled')
    present, images = target_state(invoke)
    bound = None
    if journals.is_dir() and not journals.is_symlink():
        values = []
        for path in journals.rglob('*.json'):
            if path.is_symlink():
                raise RuntimeError('journal-symlink')
            values.append(upper(json.loads(path.read_text())))
        bound = max([11] + values) if values else None
    return {'status': 'CLOUD_CONTAINMENT_PASS' if not present and not images and bound is not None else 'RECONCILIATION_REQUIRED',
            'secretV1': 'DISABLED', 'qualificationTargetsPresent': present, 'registryImagesPresent': images,
            'cumulativeAccessUpper': bound,
            'newJobs': 0, 'payloadReads': 0, 'journalWrites': 0}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--owner', required=True)
    args = parser.parse_args()

    def invoke(*command):
        result = subprocess.run(['gcloud', *command, '--quiet', '--account=' + args.owner],
                                capture_output=True, text=True, timeout=40, check=False)
        if result.returncode:
            raise RuntimeError('gcloud-' + command[0] + '-failed-output-withheld')
        return result.stdout.strip()

    try:
        result = checkpoint(args.owner, invoke, Path.home() / '.nospace-unified-20261230-01-state')
    except Exception as error:
        result = {'status': 'CONTAINMENT_RECONCILIATION_REQUIRED',
                  'code': str(error) if isinstance(error, RuntimeError) else type(error).__name__}
    print(json.dumps(result))
    return 0 if result['status'] == 'CLOUD_CONTAINMENT_PASS' else 1


if __name__ == '__main__':
    raise SystemExit(main())
