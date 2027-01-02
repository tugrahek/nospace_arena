"""Resume the route repair only after prior cleanup and unused access are observed."""
import datetime as dt
import json
from pathlib import Path
import re
from qcore import (Ledger, IMAGE, IMAGE_URI, PACKAGE, VERSION, PROJECT, NUMBER,
                   require, epoch, stamp)

RUN = 'health-75a2dcc'
OLD_IMAGE = 'sha256:b46df367878b90115c410791d8b3239fbbe37775dcaa959f2824c378b7f81256'
LATEST = 'window2/manifest1/linux/httpfix'
COUNTERS = {'cumulativeAccessUpper', 'cumulativeUpper', 'priorCumulativeUpper', 'priorConservativeUpper'}


def authorization(prior, args):
    """A future explicit Owner command binds one fixed window; preparation grants no time."""
    require(len(args) == 2 and args[0] == '--approved-window-start', 'fresh-owner-window-required')
    start = args[1]
    require(start.endswith('Z') and len(start) == 20, 'window-format')
    require(prior['package'] == PACKAGE and prior['status'] == 'OWNER_APPROVED' and
            prior['acceptedImage'] == OLD_IMAGE and prior['priorConservativeUpper'] == 11 and
            prior['cumulativeSecretAccessLimit'] == 13 and prior['additionalSecretAccessLimit'] == 2 and
            prior['combinedPretaxUsdLimit'] == '1.00' and prior['incrementalPretaxUsdLimit'] == '0.90',
            'prior-authorization-mismatch')
    begin = dt.datetime.fromtimestamp(epoch(start), dt.timezone.utc)
    end = (begin + dt.timedelta(hours=4)).isoformat().replace('+00:00', 'Z')
    require(epoch(start) >= epoch(prior['start']) and
            epoch(end) < epoch(prior['originalReaderExpiry'][:19]+'Z'), 'window-bounds')
    return {**prior, 'start': start, 'deadline': end, 'acceptedImage': IMAGE,
            'imageUri': IMAGE_URI+'@'+IMAGE, 'priorAuthorization': prior,
            'renewalId': RUN, 'renewalBasis': 'EXPLICIT_OWNER_COMMAND_FIXED_FOUR_HOURS',
            'ownerInstruction': 'Approved window for remaining R6/R3b; same cumulative13/USD1.00; route repair'}


def recorded_upper(value, baseline, ceiling):
    """Cumulative snapshots overlap: take their maximum, never sum or reset them."""
    upper = baseline
    if isinstance(value, dict):
        for key, child in value.items():
            if key in COUNTERS:
                require(type(child) is int and 0 <= child <= ceiling, 'prior-counter-invalid')
                upper = max(upper, child)
            else:
                upper = max(upper, recorded_upper(child, baseline, ceiling))
    elif isinstance(value, list):
        for child in value:
            upper = max(upper, recorded_upper(child, baseline, ceiling))
    return upper


def journal_history(root, prior):
    """Inspect existing directories read-only, including siblings; never create missing journals."""
    pending, history, reservations = [root.folder], [], []
    upper, ceiling = prior['priorConservativeUpper'], prior['cumulativeSecretAccessLimit']
    while pending:
        folder = pending.pop()
        require(not folder.is_symlink(), 'prior-child-symlink')
        records = {}
        for path in sorted(folder.iterdir()):
            require(not path.is_symlink(), 'prior-record-symlink')
            if path.is_dir():
                pending.append(path)
            elif path.suffix == '.json':
                value = json.loads(path.read_text())
                records[path.stem] = value
                upper = max(upper, recorded_upper(value, prior['priorConservativeUpper'], ceiling))
                reserved = re.fullmatch(r'job\d+-(reservation|execute|pass)', path.stem)
                reserved = reserved or (isinstance(value, dict) and value.get('payloadRequestsReserved', 0))
                if reserved or (path.stem == 'result' and isinstance(value, dict) and value.get('job1')):
                    reservations.append(path.relative_to(root.folder).as_posix())
        result, failure, cleanup = (records.get(k) or {} for k in ('result', 'failure', 'cleanup'))
        history.append({'ledger': folder.relative_to(root.folder).as_posix(),
                        'recordedCounterUpper': recorded_upper(records, 0, ceiling),
                        'stages': {k: result[k] for k in ('r4', 'r5', 'r6') if k in result},
                        'failure': failure.get('code'), 'cleanup': cleanup.get('status')})
    require(not reservations, 'prior-access-reserved-no-replay')
    require(upper < ceiling, 'cumulative-access-limit-exhausted')
    return sorted(history, key=lambda row: row['ledger']), upper


def latest_outcome(previous):
    """Validate the actual HTTP-1 failure leaf, rather than imposing it on an ancestor."""
    result, failure, cleanup = (previous.read(k) for k in ('result', 'failure', 'cleanup'))
    require(result and result.get('package') == PACKAGE and
            result.get('r4') == 'PASS' and result.get('r5') == 'PASS' and
            result.get('r6') == 'NOT_PASS' and result.get('qualification') == 'NOT_PASS' and
            type(result.get('cumulativeAccessUpper')) is int and not result.get('job1'),
            'prior-outcome-uncertain')
    require(failure and failure.get('status', 'STOP_NO_NEW_WORK' if set(failure) == {'code', 'time'} else None) == 'STOP_NO_NEW_WORK' and
            failure.get('code') == 'unexpected-http-1' and result.get('failure') == failure,
            'prior-not-health-route-failure')
    require(cleanup and cleanup.get('status') == 'PASS' and result.get('cloudCleanup') == cleanup,
            'prior-cleanup-incomplete')
    contained = previous.read('secret-contained')
    require(contained and contained.get('state') == 'DISABLED' and
            contained.get('version') in (VERSION, VERSION.replace(PROJECT, NUMBER)), 'prior-secret-not-contained')
    return {'result': result, 'cleanup': cleanup, 'secret': contained,
            'latestLedger': LATEST, 'acceptedStages': ['R4', 'R5'],
            'httpFailure': {'code': failure['code'], 'ownerReportedStatus': 404,
                            'statusSource': 'OWNER_REPORT_NOT_RAW_STATUS_RECORD'}}


def prior_evidence(root, prior):
    """Reconcile every existing journal; use the Owner-identified latest leaf for the final outcome."""
    marker = root.read('window2-renewal')
    require(marker and marker.get('start') == prior['start'] and
            marker.get('deadline') == prior['deadline'], 'prior-window-binding')
    require((root.folder/'window2').is_dir(), 'prior-window-journal-required')
    window = Ledger(root.folder/'window2', prior)
    launch = window.read('launch')
    require(launch and launch.get('start') == prior['start'] and
            launch.get('deadline') == prior['deadline'], 'prior-launch-binding')
    history, upper = journal_history(root, prior)
    latest_path = root.folder/LATEST
    require(latest_path.is_dir(), 'latest-journal-required')
    evidence = latest_outcome(Ledger(latest_path, prior))
    return {**evidence, 'history': history, 'priorCumulativeUpper': upper}


def select_ledger(home, auth):
    """One exclusive child; restart is cleanup-only, including after its window expires."""
    root_path = Path(home)/('.nospace-'+PACKAGE+'-state')
    require(root_path.is_dir() and not root_path.is_symlink(), 'prior-journal-required')
    root = Ledger(root_path, auth)
    marker = root.read(RUN+'-resume')
    child_path = root.folder/RUN
    if marker:
        require(marker.get('start') == auth['start'] and marker.get('deadline') == auth['deadline'] and
                marker.get('image') == IMAGE and child_path.is_dir() and not child_path.is_symlink(),
                'resume-binding-mismatch')
        child = Ledger(child_path, auth)
        require(child.read('launch'), 'incomplete-resume-no-replay')
        return child
    root.window()
    evidence = prior_evidence(root, auth['priorAuthorization'])
    require(not child_path.exists(), 'resume-child-preexisting')
    root.reserve(RUN+'-resume', {'start': auth['start'], 'deadline': auth['deadline'], 'image': IMAGE,
                               'priorCumulativeUpper': evidence['priorCumulativeUpper'],
                               'cumulativeCeiling': 13, 'usdPretaxCeiling': '1.00'})
    child = Ledger(child_path, auth)
    child.write('prior-attempt', {'evidence': evidence, 'continuedAt': stamp(), 'journalsReset': False})
    return child
