"""Publish the accepted single-platform OCI image with Docker's standard registry client."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
from qcore import HOST, IMAGE, IMAGE_URI, TAG, REPO, OWNER, require


def docker(config, *args):
    env = dict(os.environ, CLOUDSDK_CORE_ACCOUNT=OWNER)
    result = subprocess.run(['docker', '--config', str(config), *args], env=env,
                            capture_output=True, timeout=240, check=False)
    require(result.returncode == 0, 'docker-' + args[0] + '-failed-no-replay')
    return result.stdout.decode('utf8')


def read_blob(archive, digest):
    require(digest.startswith('sha256:') and len(digest) == 71, 'image-descriptor')
    with archive.extractfile('blobs/sha256/' + digest[7:]) as stream:
        data = stream.read(1024 * 1024 + 1)
    require(len(data) <= 1024 * 1024 and
            'sha256:' + hashlib.sha256(data).hexdigest() == digest, 'image-metadata-integrity')
    return json.loads(data)


class Registry:
    def __init__(self, api, image_tar):
        self.api, self.ledger, self.image_tar = api, api.ledger if api else None, Path(image_tar)
        with tarfile.open(image_tar) as archive:
            index = json.load(archive.extractfile('index.json'))
            require(len(index['manifests']) == 1 and
                    index['manifests'][0]['digest'] == IMAGE, 'archive-root-mismatch')
            manifest = read_blob(archive, IMAGE)
            require('manifests' not in manifest, 'single-platform-image-required')
            self.config_digest = manifest['config']['digest']
            config = read_blob(archive, self.config_digest)
            require(config['os'] == 'linux' and config['architecture'] == 'amd64' and
                    config['config']['User'] == 'node' and
                    config['config']['WorkingDir'] == '/app', 'accepted-image-runtime-mismatch')

    def prepare(self):
        """Resolve local tool/image failures before enabling any cloud credential."""
        require(all(shutil.which(name) for name in ('docker', 'gcloud', 'docker-credential-gcloud')),
                'docker-gcloud-tools-required')
        with tempfile.TemporaryDirectory(prefix='nospace-docker-') as folder:
            config = Path(folder) / 'config.json'
            config.write_text(json.dumps({'credHelpers': {HOST: 'gcloud'}}), encoding='utf8')
            os.chmod(config, 0o600)
            docker(folder, 'load', '--input', str(self.image_tar))
            observed = json.loads(docker(folder, 'image', 'inspect', self.config_digest))
            require(len(observed) == 1 and observed[0]['Id'] == self.config_digest,
                    'docker-image-identity')
            target = IMAGE_URI + ':' + TAG
            docker(folder, 'tag', self.config_digest, target)
        self.prepared = True

    def push(self):
        """No bespoke upload protocol, credential file, retry or image rebuild."""
        require(self.api is not None, 'registry-api-required')
        if not getattr(self, 'prepared', False):
            self.prepare()
        baseline = self.api.pages('ar', REPO + '/dockerImages?pageSize=100', 'dockerImages')
        require(not baseline, 'unexpected-registry-content')
        self.ledger.write('registry-baseline', {'images': [], 'versions': [IMAGE]})
        with tempfile.TemporaryDirectory(prefix='nospace-docker-') as folder:
            config = Path(folder) / 'config.json'
            config.write_text(json.dumps({'credHelpers': {HOST: 'gcloud'}}), encoding='utf8')
            os.chmod(config, 0o600)
            self.ledger.reserve('artifact-push', {'root': IMAGE, 'versions': [IMAGE]})
            docker(folder, 'push', IMAGE_URI + ':' + TAG)
        remote = self.api.pages('ar', REPO + '/dockerImages?pageSize=100', 'dockerImages')
        require(len(remote) == 1 and remote[0]['uri'] == IMAGE_URI + '@' + IMAGE,
                'remote-root-mismatch-no-deploy')
        self.ledger.write('artifact-bound', {'root': IMAGE, 'image': IMAGE_URI + '@' + IMAGE,
                                          'versions': [IMAGE], 'transport': 'docker-gcloud-helper'})
        return IMAGE_URI + '@' + IMAGE
