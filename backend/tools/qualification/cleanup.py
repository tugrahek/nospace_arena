"""Reconcile before cleanup; never recreate, replay, adopt or delete unrelated resources."""
import urllib.parse
from qcore import (PROJECT, NUMBER, PACKAGE, SERVICE, JOB, REPO, VERSION, TAG, OWNER,
                   Stop, cli, epoch, require, same_spec, stamp)
from cloud_ops import mutate, all_run_resources


def own_resource(api, kind, expected):
    name = SERVICE if kind == 'service' else JOB
    if not api.ledger.read(kind + '-create'):
        return None
    actual = api.get('run', name, absent=True, containment=True)
    if actual is None:
        return None
    require(actual.get('labels', {}).get('qualification-package') == PACKAGE and
            actual.get('uid') and epoch(actual['createTime']) >= epoch(api.ledger.auth['start']) and
            same_spec(actual, expected), 'cleanup-unproven-' + kind + '-ownership')
    observed = api.ledger.read(kind + '-observed')
    require(observed is None or observed['uid'] == actual['uid'], 'cleanup-uid-mismatch')
    api.ledger.write(kind + '-cleanup-observed', actual)
    return actual


def cancel_execution(api, job):
    if job is None:
        return
    rows = api.pages('run', JOB + '/executions?pageSize=100', 'executions', True)
    require(len(rows) <= 1, 'unexpected-executions')
    for e in rows:
        require(api.ledger.read('job1-reservation') and api.ledger.read('job1-execute') and
                e['name'].startswith(JOB + '/executions/') and
                epoch(e['createTime']) >= epoch(api.ledger.auth['start']), 'unproven-execution')
        api.ledger.write('execution-cleanup-observed', e)
        if not e.get('completionTime'):
            key = 'execution-cancel'
            if api.ledger.read(key) is None:
                op = mutate(api, key, 'run', e['name'] + ':cancel', 'POST',
                            {'etag': e['etag']}, True)
                api.operation('run', op, True)
            current = api.get('run', e['name'], containment=True)
            require(bool(current.get('completionTime')), 'execution-still-active-no-replay')


def disable_secret(api):
    # Allowed even if preflight failed: exact pre-existing version only, never a payload GET.
    v = api.get('sm', VERSION, containment=True)
    require(v['name'] in (VERSION, VERSION.replace(PROJECT, NUMBER)) and
            v['state'] in ('ENABLED', 'DISABLED'), 'cleanup-secret-state')
    if v['state'] == 'ENABLED':
        require(api.ledger.read('version-disable') is None, 'disable-unreconciled-no-replay')
        mutate(api, 'version-disable', 'sm', VERSION + ':disable', 'POST', {}, True)
    current = api.get('sm', VERSION, containment=True)
    require(current['state'] == 'DISABLED', 'secret-not-disabled')
    api.ledger.write('secret-contained', {'version': current['name'], 'state': current['state'], 'time': stamp()})


def delete_resource(api, kind, actual):
    if actual is None:
        return
    name = SERVICE if kind == 'service' else JOB
    key = kind + '-delete'
    if api.ledger.read(key) is None:
        op = mutate(api, key, 'run', name + '?etag=' + urllib.parse.quote(actual['etag'], safe=''),
                    'DELETE', containment=True)
        api.operation('run', op, True)
    require(api.get('run', name, absent=True, containment=True) is None, 'delete-pending-no-replay')
    api.ledger.write(kind + '-deleted', {'name': name, 'uid': actual['uid'], 'time': stamp()})


def delete_artifact(api):
    pushed = api.ledger.read('artifact-push')
    if pushed is None:
        return
    require(api.ledger.read('registry-baseline')['images'] == [], 'artifact-preexistence')
    for kind in ('services', 'jobs'):
        rows = all_run_resources(kind)
        require(not rows, 'artifact-reference-uncertain-retained')
    versions = api.pages('ar', REPO + '/packages/backend/versions?view=FULL&pageSize=100', 'versions', True)
    allowed = set(pushed['versions'])
    require(all(v['name'].split('/')[-1] in allowed for v in versions), 'unexpected-artifact-version')
    for v in versions:
        require(all(t['name'].split('/')[-1] == TAG and t['version'] == v['name']
                    for t in v.get('relatedTags', [])), 'artifact-other-tag-retained')
        require(epoch(v['createTime']) >= epoch(api.ledger.auth['start']), 'artifact-preexisting-retained')
    for sha in reversed(pushed['versions']):
        v = next((v for v in versions if v['name'].split('/')[-1] == sha), None)
        if v is None:
            continue
        key = 'artifact-delete-' + sha[7:]
        if api.ledger.read(key) is None:
            op = mutate(api, key, 'ar', v['name'] + '?force=true', 'DELETE', containment=True)
            api.operation('ar', op, True)
        require(api.get('ar', v['name'], absent=True, containment=True) is None, 'artifact-delete-pending')
    api.ledger.write('artifact-deleted', {'versions': pushed['versions'], 'time': stamp(),
                                       'providerGarbageCollectionBilling': 'NOT_OBSERVED'})


def cleanup(api, docs):
    errors = []
    # Prove the existing human identity before any cleanup mutation, including recovery invocation.
    try:
        require(cli('config', 'get-value', 'auth/impersonate_service_account') in ('', '(unset)'), 'cleanup-impersonation')
        require(cli('auth', 'list', '--filter=status:ACTIVE', '--format=value(account)') == OWNER, 'cleanup-owner')
    except Exception:
        api.ledger.write('cleanup', {'status': 'UNKNOWN', 'errors': ['owner-control-unavailable']})
        return
    resources = {}
    for kind in ('job', 'service'):
        try:
            resources[kind] = own_resource(api, kind, docs[kind])
        except Exception as e:
            errors.append(str(e) if isinstance(e, Stop) else 'resource-reconcile-failed')
    for action in (lambda: cancel_execution(api, resources.get('job')),
                   lambda: disable_secret(api),
                   lambda: delete_resource(api, 'job', resources.get('job')),
                   lambda: delete_resource(api, 'service', resources.get('service')),
                   lambda: delete_artifact(api)):
        try:
            action()
        except Exception as e:
            errors.append(str(e) if isinstance(e, Stop) else 'cleanup-call-failed-output-withheld')
    api.ledger.write('cleanup', {'status': 'PASS' if not errors else 'INCOMPLETE', 'errors': errors,
                               'readerContainment': 'AGENT_LOCAL_REQUIRED', 'time': stamp()})
