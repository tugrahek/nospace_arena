"""Bounded control-plane operations for the approved isolated target."""
import copy
import json
import time
import urllib.error
import urllib.parse
import urllib.request
from qcore import (PROJECT, NUMBER, OWNER, REGION, PACKAGE, RUNTIME, PARENT,
                   SERVICE, JOB, REPO, SECRET, VERSION, Stop, cli, epoch,
                   require, same_spec, stamp)

# Documented per-project/per-region allocation over one minute; one service plus one Job.
QUOTA_REQUIREMENTS = {
    'run.googleapis.com/cpu_allocation': ('cpu', 2000, 'milli-vCPU'),
    'run.googleapis.com/mem_allocation': ('memory', 2 * 1024**3, 'bytes'),
}


def mutate(api, key, kind, path, method, body=None, containment=False):
    api.ledger.reserve(key, {'kind': kind, 'path': path, 'method': method}, containment)
    r = api.get(kind, path, method, body, containment=containment)
    api.ledger.write(key + '-response', r)
    return r


def all_run_resources(kind):
    """Existing CLI supports all-region lists; v2 services.list forbids the '-' wildcard."""
    require(kind in ('services', 'jobs'), 'run-list-kind')
    rows = json.loads(cli('run', kind, 'list', '--project=' + PROJECT, '--format=json'))
    require(isinstance(rows, list) and len(rows) <= 1000, 'run-inventory-limit')
    return rows


def preflight(api):
    require(cli('config', 'get-value', 'auth/impersonate_service_account') in ('', '(unset)'), 'impersonation-forbidden')
    require(cli('auth', 'list', '--filter=status:ACTIVE', '--format=value(account)') == OWNER, 'owner-account-mismatch')
    project = api.get('crm', 'projects/' + PROJECT)
    require(project['name'] == 'projects/' + NUMBER and project['projectId'] == PROJECT and
            project['state'] == 'ACTIVE', 'project-mismatch')
    enabled = api.pages('usage', 'v1/projects/' + NUMBER + '/services?filter=state:ENABLED&pageSize=200', 'services')
    names = {x['config']['name'] for x in enabled}
    require({'run.googleapis.com', 'artifactregistry.googleapis.com', 'secretmanager.googleapis.com',
             'logging.googleapis.com'}.issubset(names), 'required-api-disabled')
    require('containerscanning.googleapis.com' not in names, 'scanner-api-enabled')
    repo = api.get('ar', REPO)
    require(repo['name'].replace(NUMBER, PROJECT) == REPO and repo['format'] == 'DOCKER' and
            repo.get('mode', 'STANDARD_REPOSITORY') == 'STANDARD_REPOSITORY', 'registry-config')
    require(repo.get('vulnerabilityScanningConfig', {}).get('enablementState') == 'SCANNING_DISABLED' and
            repo.get('vulnerabilityScanningConfig', {}).get('enablementConfig') == 'DISABLED', 'registry-scanner-state')
    require(int(repo.get('sizeBytes', 0)) <= 1024**3, 'registry-cost-envelope')
    for kind in ('services', 'jobs'):
        rows = all_run_resources(kind)
        require(not rows, 'unexpected-existing-run-' + kind)
    quota = api.pages('usage', f'v1beta1/projects/{NUMBER}/services/run.googleapis.com/consumerQuotaMetrics?view=FULL&pageSize=200', 'metrics')
    api.ledger.write('quota-observed', {'metrics': quota, 'time': stamp()})
    api.ledger.write('quota-checked', check_quota(quota))
    api.ledger.write('preflight', {'project': project, 'repository': repo, 'quota': quota,
                                  'existingServices': 0, 'existingJobs': 0, 'time': stamp()})
    secret = api.get('sm', SECRET)
    replicas = secret.get('replication', {}).get('userManaged', {}).get('replicas', [])
    require([r['location'] for r in replicas] == [REGION] and
            secret.get('expireTime') == '2027-01-29T22:10:11.787530768Z', 'secret-metadata-mismatch')
    version = api.get('sm', VERSION)
    require(version['name'] in (VERSION, VERSION.replace(PROJECT, NUMBER)) and
            version['state'] in ('ENABLED', 'DISABLED'), 'secret-version-state')
    api.ledger.write('secret-initial', {'state': version['state'], 'expiry': secret['expireTime']})
    if version['state'] == 'DISABLED':
        mutate(api, 'version-enable', 'sm', VERSION + ':enable', 'POST', {})
    require(api.get('sm', VERSION)['state'] == 'ENABLED', 'version-not-enabled')


def check_quota(metrics):
    """Check exact allocation metrics in the target region, using documented base units."""
    found = {}
    for metric in metrics:
        name = metric.get('metric')
        if name not in QUOTA_REQUIREMENTS:
            continue
        key, minimum, unit = QUOTA_REQUIREMENTS[name]
        for limit in metric.get('consumerQuotaLimits', []):
            for b in limit.get('quotaBuckets', []):
                if b.get('dimensions') != {'region': REGION}:
                    continue
                val = int(b.get('effectiveLimit', 0))
                require(val == -1 or val >= minimum, 'insufficient-' + key + '-quota')
                found.setdefault(key, {'metric': name, 'region': REGION, 'unit': unit,
                                       'required': minimum, 'effectiveLimits': []})
                found[key]['effectiveLimits'].append(val)
    require(set(found) == {'cpu', 'memory'}, 'regional-quota-not-observed')
    return found


def manifests(folder, auth, image):
    docs = json.loads((folder / 'manifests.json').read_text())
    for kind in ('service', 'job'):
        d = docs[kind]
        require(d['name'] == (SERVICE if kind == 'service' else JOB), 'manifest-name')
        d['labels']['qualification-package'] = PACKAGE
        containers = d['template']['containers'] if kind == 'service' else d['template']['template']['containers']
        require(len(containers) == 1, 'manifest-container-count')
        c = containers[0]
        config = json.loads(c['env'][0]['value'])
        config['image'], config['neon']['sessionExpiresAt'] = image, auth['deadline']
        require(config['passwordVersion'] == VERSION, 'secret-pin-changed')
        c['image'], c['env'][0]['value'] = image, json.dumps(config, separators=(',', ':'))
    return docs


def deploy(api, docs):
    for kind, name in (('service', SERVICE), ('job', JOB)):
        plural = kind + 's'
        require(api.get('run', name, absent=True) is None, 'target-already-exists')
        path = PARENT + '/' + plural + '?' + kind + 'Id=' + name.split('/')[-1]
        op = mutate(api, kind + '-create', 'run', path, 'POST', docs[kind])
        api.operation('run', op)
        actual = api.get('run', name)
        require(same_spec(actual, docs[kind]), 'deployed-' + kind + '-config-mismatch')
        require(actual.get('uid') and actual.get('generation') == '1', 'unexpected-generation')
        api.ledger.write(kind + '-observed', actual)
    policy = api.get('run', SERVICE + ':getIamPolicy')
    require(not any(m in ('allUsers', 'allAuthenticatedUsers') for b in policy.get('bindings', [])
                    for m in b.get('members', [])), 'public-service-binding')
    service = api.ledger.read('service-observed')
    require(not service.get('invokerIamDisabled', False) and not service.get('customAudiences'), 'iam-config')
    revisions = api.pages('run', SERVICE + '/revisions?pageSize=100', 'revisions')
    require(len(revisions) == 1 and revisions[0]['name'] == service['latestReadyRevision'], 'revision-count')
    revision = api.get('run', service['latestReadyRevision'])
    require(revision['containers'][0]['image'] == docs['service']['template']['containers'][0]['image'], 'revision-image')
    api.ledger.write('service-policy-revision', {'policy': policy, 'revision': revision})
    return service['uri']


def http_checks(api, uri):
    parsed = urllib.parse.urlparse(uri)
    require(parsed.scheme == 'https' and parsed.netloc.endswith('.run.app') and
            not parsed.username and not parsed.query and parsed.path in ('', '/'), 'service-uri')
    cases = [(False, 'GET', '/health', (401, 403)), (True, 'GET', '/health', (200,)),
             (True, 'GET', '/ready', (503,)), (True, 'GET', '/v1/progress', (503,)),
             (True, 'POST', '/v1/purchases/verify', (503,)),
             (True, 'POST', '/operator/qualification-probe', (503,))]
    token = cli('auth', 'print-identity-token')
    results = []
    for i, (auth, method, path, expected) in enumerate(cases, 1):
        api.ledger.reserve('http-' + str(i), {'path': path, 'method': method})
        headers = {'Content-Type': 'application/json', 'Connection': 'close'}
        if auth:
            headers['Authorization'] = 'Bearer ' + token
        req = urllib.request.Request(uri.rstrip('/') + path, method=method,
                                     data=b'{}' if method == 'POST' else None, headers=headers)
        try:
            r = api.opener.open(req, timeout=35)
        except urllib.error.HTTPError as e:
            r = e
        with r:
            code, data = r.code, r.read(65537)
        require(len(data) <= 65536 and code in expected, 'unexpected-http-' + str(i))
        if auth:
            body = json.loads(data)
            require(body == ({'status': 'ok'} if code == 200 else {'error': 'service-not-configured'}), 'http-body')
        results.append({'path': path, 'method': method, 'authenticated': auth, 'status': code})
        api.ledger.write('http-results', results)


def execution_pass(execution, tasks):
    require(execution.get('taskCount') == 1 and execution.get('parallelism') == 1 and
            execution.get('succeededCount') == 1 and execution.get('failedCount', 0) == 0 and
            execution.get('cancelledCount', 0) == 0 and execution.get('retriedCount', 0) == 0, 'execution-not-pass')
    require(any(c['type'] == 'Completed' and c['state'] == 'CONDITION_SUCCEEDED'
                for c in execution.get('conditions', [])), 'execution-incomplete')
    require(len(tasks) == 1, 'task-count')
    task = tasks[0]
    require(task.get('index', 0) == 0 and task.get('retried', 0) == 0 and task.get('maxRetries', 0) == 0 and
            task.get('serviceAccount') == RUNTIME and task.get('timeout') == '60s' and
            task.get('lastAttemptResult', {}).get('exitCode', 0) == 0 and
            task.get('lastAttemptResult', {}).get('termSignal', 0) == 0 and
            any(c['type'] == 'Completed' and c['state'] == 'CONDITION_SUCCEEDED'
                for c in task.get('conditions', [])), 'task-attempt-not-pass')


def run_job(api):
    api.ledger.slot(1)
    op = mutate(api, 'job1-execute', 'run', JOB + ':run', 'POST', {})
    metadata = op.get('metadata', {})
    if metadata.get('name', '').startswith(JOB + '/executions/'):
        api.ledger.write('execution-identity', {'name': metadata['name'], 'uid': metadata.get('uid')})
    execution = api.operation('run', op)
    name = execution.get('name', '')
    require(name.startswith(JOB + '/executions/') and len(name.split('/')) == 8, 'execution-name')
    api.ledger.write('execution-identity', {'name': name, 'uid': execution['uid']})
    execution = api.get('run', name)
    tasks = api.pages('run', name + '/tasks?pageSize=100', 'tasks')
    api.ledger.write('execution-task', {'execution': execution, 'tasks': tasks})
    execution_pass(execution, tasks)
    result = collect_result(api, name)
    api.ledger.write('job1-pass', {'execution': name, 'result': result, 'observed': stamp(),
                                'r3b': 'PASS', 'attachedRuntime': 'PASS', 'poolClosed': True})
    api.ledger.write('job2-skipped', {'reason': 'No independent current Neon control-plane state in Cloud Shell; no forced wake/suspend/poll',
                                    'coldWarm': 'NOT_MEASURED', 'containerReuse': 'NOT_MEASURED'})


def collect_result(api, name):
    query = ('resource.type="cloud_run_job" AND resource.labels.job_name="nospace-qual-arena-probe" AND '
             'labels."run.googleapis.com/execution_name"="' + name.split('/')[-1] + '"')
    for _ in range(8):
        r = api.get('logs', 'entries:list', 'POST', {'resourceNames': ['projects/' + PROJECT],
                    'filter': query, 'pageSize': 100, 'orderBy': 'timestamp asc'})
        require(not r.get('nextPageToken'), 'unexpected-log-volume')
        results = []
        for entry in r.get('entries', []):
            p = entry.get('jsonPayload')
            if p is None:
                try:
                    p = json.loads(entry.get('textPayload', ''))
                except (ValueError, TypeError):
                    continue
            if isinstance(p, dict) and p.get('kind') == 'qualification-job-result':
                results.append(p)
        if results:
            require(len(results) == 1, 'job-result-count')
            p = results[0]
            fields = {'kind', 'status', 'scope', 'execution', 'processInstanceId', 'probeElapsedMs',
                      'processUptimeMs', 'containerReuse', 'neonWakeState'}
            require(set(p) == fields and p['status'] == 'PASS' and p['scope'] == 'session-marker-only' and
                    p['execution'] == name.split('/')[-1] and p['containerReuse'] == 'NOT_MEASURED' and
                    p['neonWakeState'] == 'NOT_MEASURED', 'job-result-invalid')
            return p
        time.sleep(4)
    raise Stop('successful-execution-result-log-not-observed')
