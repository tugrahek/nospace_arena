"""Private, single-package controls. No credential payload API exists here."""
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request

PROJECT = 'nospace-stg-arena'
NUMBER = '629702504108'
OWNER = os.environ.get('NOSPACE_QUAL_OWNER', '')
REGION = 'europe-west3'
PACKAGE = 'unified-20261230-01'
RUNTIME = 'nospace-qual-runtime@nospace-stg-arena.iam.gserviceaccount.com'
PARENT = f'projects/{PROJECT}/locations/{REGION}'
SERVICE = PARENT + '/services/nospace-qual-arena'
JOB = PARENT + '/jobs/nospace-qual-arena-probe'
REPO = PARENT + '/repositories/qualification'
SECRET = f'projects/{PROJECT}/secrets/neon-reader'
VERSION = SECRET + '/versions/1'
IMAGE = 'sha256:adff53350b5bd50b89bd19b61c37f0803fa58ceea983a3ef5f78cf5085c46e48'
HOST = REGION + '-docker.pkg.dev'
IMAGE_PATH = PROJECT + '/qualification/backend'
IMAGE_URI = HOST + '/' + IMAGE_PATH
TAG = 'health-75a2dcc'
BASES = {'run': 'https://run.googleapis.com/v2/',
         'sm': 'https://secretmanager.googleapis.com/v1/',
         'ar': 'https://artifactregistry.googleapis.com/v1/',
         'usage': 'https://serviceusage.googleapis.com/',
         'crm': 'https://cloudresourcemanager.googleapis.com/v3/',
         'logs': 'https://logging.googleapis.com/v2/'}


class Stop(RuntimeError):
    pass


def require(ok, code):
    if not ok:
        raise Stop(code)


def stamp():
    return dt.datetime.now(dt.timezone.utc).isoformat().replace('+00:00', 'Z')


def epoch(s):
    return dt.datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()


def save(path, value, exclusive=False):
    """Fsync before submitting mutations; never reset an existing reservation."""
    path = Path(path)
    if exclusive:
        fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w', encoding='utf8') as f:
            json.dump(value, f, indent=2); f.flush(); os.fsync(f.fileno())
        return
    temp = path.with_suffix(path.suffix + '.next')
    with open(temp, 'w', encoding='utf8') as f:
        json.dump(value, f, indent=2); f.flush(); os.fsync(f.fileno())
    os.chmod(temp, 0o600)
    os.replace(temp, path)


class Ledger:
    def __init__(self, folder, auth):
        self.folder, self.auth = Path(folder), auth
        self.folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        require(not self.folder.is_symlink(), 'state-symlink')

    def read(self, key):
        p = self.folder / (key + '.json')
        require(not p.is_symlink(), 'record-symlink')
        return json.loads(p.read_text()) if p.exists() else None

    def write(self, key, value):
        save(self.folder / (key + '.json'), value)

    def reserve(self, key, value=None, containment=False):
        if not containment:
            self.window()
        save(self.folder / (key + '.json'),
             {'state': 'RESERVED_NO_REPLAY', 'time': stamp(), **(value or {})}, True)

    def window(self):
        require(epoch(self.auth['start']) <= time.time() < epoch(self.auth['deadline']), 'window-expired')
        require(epoch(self.auth['deadline']) - epoch(self.auth['start']) <= 14400, 'window-too-long')

    def slot(self, number):
        require(number in (1, 2), 'access-limit')
        if number == 2:
            require(self.read('job1-pass') is not None, 'job2-not-recovery')
            require(self.read('independent-neon-state') is not None, 'job2-no-measurement')
        base = self.access_upper(include_reserved=False)
        require(base + number <= self.auth.get('cumulativeSecretAccessLimit', 13), 'access-limit')
        self.reserve('job' + str(number) + '-reservation',
                     {'cumulativeUpper': base + number, 'payloadRequestsReserved': 1})

    def access_upper(self, include_reserved=True):
        """Carry the reconciled historical upper bound through reservations and result export."""
        prior = self.read('prior-attempt') or {}
        upper = prior.get('evidence', {}).get('priorCumulativeUpper', self.auth.get('priorConservativeUpper', 11))
        require(type(upper) is int and 0 <= upper <= self.auth.get('cumulativeSecretAccessLimit', 13), 'access-limit')
        if include_reserved:
            for number in (1, 2):
                reservation = self.read('job' + str(number) + '-reservation')
                if reservation:
                    value = reservation['cumulativeUpper']
                    require(type(value) is int and upper <= value <= self.auth.get('cumulativeSecretAccessLimit', 13), 'access-limit')
                    upper = value
        return upper


def cli(*args):
    env = dict(os.environ, CLOUDSDK_RUN_REGION='', CLOUDSDK_CORE_DISABLE_PROMPTS='1')
    result = subprocess.run(['gcloud', *args, '--quiet', '--account=' + OWNER],
                            capture_output=True, timeout=30, check=False, env=env)
    require(result.returncode == 0, 'gcloud-command-failed-output-withheld')
    return result.stdout.decode('utf8').strip()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise Stop('redirect-refused')


class Api:
    def __init__(self, ledger):
        self.ledger = ledger
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

    def raw(self, url, method='GET', data=None, headers=None, absent=False, limit=8*1024*1024):
        req = urllib.request.Request(url, method=method, data=data, headers=headers or {})
        try:
            with self.opener.open(req, timeout=120 if data else 30) as r:
                body = r.read(limit + 1)
                require(len(body) <= limit, 'response-limit')
                return dict(r.headers), body
        except urllib.error.HTTPError as e:
            if absent and e.code == 404:
                return None
            raise Stop('http-' + str(e.code)) from None
        except (OSError, TimeoutError):
            raise Stop('transport-ambiguous-no-replay') from None

    def get(self, kind, path, method='GET', body=None, absent=False, containment=False):
        require(kind in BASES and not path.startswith(('/', 'http')), 'api-target')
        require(':access' not in path and ':addVersion' not in path, 'owner-payload-forbidden')
        if not containment:
            self.ledger.window()
        token = cli('auth', 'print-access-token')
        raw = self.raw(BASES[kind] + path, method,
                       None if body is None else json.dumps(body).encode(),
                       {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'}, absent)
        return None if raw is None else json.loads(raw[1] or b'{}')

    def pages(self, kind, path, field, containment=False):
        rows, page = [], ''
        for _ in range(8):
            suffix = ('&' if '?' in path else '?') + 'pageToken=' + urllib.parse.quote(page) if page else ''
            r = self.get(kind, path + suffix, containment=containment)
            rows.extend(r.get(field, [])); page = r.get('nextPageToken', '')
            require(len(rows) <= 1000, 'inventory-limit')
            if not page:
                return rows
        raise Stop('pagination-limit')

    def operation(self, kind, op, containment=False):
        deadline = time.monotonic() + 240
        while not op.get('done'):
            require(time.monotonic() < deadline, 'operation-pending-reconcile')
            time.sleep(2)
            op = self.get(kind, op['name'], containment=containment)
        key = hashlib.sha256(op['name'].encode()).hexdigest()[:16]
        self.ledger.write('operation-final-' + key, op)
        require('error' not in op, 'operation-failed')
        return op.get('response', {})


def same_spec(actual, expected):
    """API defaults for omitted false/zero are equivalent; extra objects never replace requested fields."""
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(
            same_spec(actual.get(k, False if v is False else 0 if type(v) is int and v == 0 else None), v)
            for k, v in expected.items())
    if isinstance(expected, list):
        return isinstance(actual, list) and len(actual) == len(expected) and all(
            same_spec(a, b) for a, b in zip(actual, expected))
    return type(actual) is type(expected) and actual == expected
