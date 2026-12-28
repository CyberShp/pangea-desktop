"""Compare GitHub's recorded asset digests with the five verified local files."""
import hashlib
import json
from pathlib import Path
import sys

root, phase, tag, commit = sys.argv[1:]
remote = json.load(sys.stdin)
installer = f'PANGEA-Desktop-Setup-{tag[1:]}-x64.exe'
names = {installer, installer + '.sha256', 'release.json', 'release.json.sig', 'installed-latest.json'}
files = {}
for path in Path(root).iterdir():
    if path.name not in names or path.is_symlink() or not path.is_file():
        sys.exit('Unexpected local release asset.')
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    files[path.name] = ('sha256:' + digest.hexdigest(), path.stat().st_size)
uploaded = {a['name']: (a['digest'], a['size']) for a in remote['assets'] if a['state']=='uploaded'}
if (phase not in ('draft','published') or remote.get('prerelease') is not False or remote['draft'] is not (phase=='draft') or
        remote['tag_name'] != tag or remote['target_commitish'] != commit or
        len(remote['assets']) != len(names) or set(files) != names or files != uploaded):
    sys.exit('Release metadata or asset bytes differ. Inspect the release before proceeding.')
print('Checked release', tag, phase)
