"""Continue only after the actual registry-target stop has been fully cleaned; never replay its mutations."""
from pathlib import Path
from health_resume import RUN, journal_history
from qcore import Ledger, IMAGE, PACKAGE, PROJECT, NUMBER, VERSION, require, stamp

FIX = 'standard-cli-v1'


def verify_registry_stop(parent, auth):
    """Use the observed stop/result/cleanup records as the continuation boundary."""
    launch, result, failure = (parent.read(k) for k in ('launch', 'result', 'failure'))
    require(launch and all(launch.get(k) == auth[k] for k in ('start','deadline')), 'registry-prior-window-mismatch')
    require(failure and failure.get('status') == 'STOP_NO_NEW_WORK' and
            failure.get('code') == 'registry-upload-target', 'registry-prior-failure-mismatch')
    require(result and result.get('package') == PACKAGE and result.get('failure') == failure and
            result.get('qualification') == 'NOT_PASS' and result.get('r6') == 'NOT_PASS' and
            result.get('r3b') == 'NOT_PASS' and type(result.get('cumulativeAccessUpper')) is int and
            11 <= result['cumulativeAccessUpper'] <= 13 and
            not result.get('job1') and not result.get('newImageBinding') and not result.get('newRuntimeBinding'),
            'registry-prior-outcome-uncertain')
    cleanup = parent.read('cleanup')
    require(cleanup and cleanup.get('status') == 'PASS' and result.get('cloudCleanup') == cleanup,
            'registry-prior-cleanup-incomplete')
    contained = parent.read('secret-contained')
    require(contained and contained.get('state') == 'DISABLED' and
            contained.get('version') in (VERSION,VERSION.replace(PROJECT,NUMBER)), 'registry-secret-not-contained')
    push, deleted, baseline = (parent.read(k) for k in ('artifact-push','artifact-deleted','registry-baseline'))
    require(push and push.get('root') == IMAGE and push.get('versions') == [IMAGE] and
            deleted and deleted.get('versions') == [IMAGE] and baseline and baseline.get('images') == [],
            'registry-artifact-cleanup-uncertain')
    require(not any(parent.read(k) for k in ('service-create','job-create','job1-reservation',
                                            'job1-execute','job2-reservation')), 'registry-prior-runtime-work')
    return {'result':result,'cleanup':cleanup,'secret':contained,'artifactDeleted':deleted}


def select_registry_ledger(home, auth):
    """A distinct child under the stopped launch; original records and cumulative counters remain intact."""
    root_path = Path(home)/('.nospace-'+PACKAGE+'-state')
    require(root_path.is_dir() and not root_path.is_symlink(), 'registry-root-journal-required')
    root = Ledger(root_path,auth)
    binding = root.read(RUN+'-resume')
    require(binding and all(binding.get(k) == auth[k] for k in ('start','deadline')) and
            binding.get('image') == IMAGE, 'registry-root-binding')
    parent_path = root.folder/RUN
    require(parent_path.is_dir() and not parent_path.is_symlink(), 'registry-parent-journal-required')
    parent = Ledger(parent_path,auth)
    marker, child_path = parent.read(FIX+'-resume'), parent.folder/FIX
    if marker:
        require(all(marker.get(k) == auth[k] for k in ('start','deadline')) and marker.get('image') == IMAGE and
                child_path.is_dir() and not child_path.is_symlink(), 'registry-child-binding')
        child = Ledger(child_path,auth)
        require(child.read('launch'), 'registry-incomplete-child-no-replay')
        return child
    parent.window()
    evidence = verify_registry_stop(parent,auth)
    history, upper = journal_history(root,auth['priorAuthorization'])
    require(upper >= evidence['result']['cumulativeAccessUpper'], 'registry-counter-mismatch')
    require(not child_path.exists(), 'registry-child-preexisting')
    parent.reserve(FIX+'-resume',{'start':auth['start'],'deadline':auth['deadline'],'image':IMAGE,
                                'priorCumulativeUpper':upper,'cumulativeCeiling':13,'usdPretaxCeiling':'1.00'})
    child = Ledger(child_path,auth)
    child.write('prior-attempt',{'evidence':{**evidence,'history':history,'priorCumulativeUpper':upper},
                                'continuedAt':stamp(),'journalsReset':False})
    return child
