"""Compare GitHub's recorded asset digests with the four verified local files."""
import hashlib
import json
from pathlib import Path
import sys

root, phase, tag, commit = sys.argv[1:]
remote = json.load(sys.stdin)
files = {p.name: ('sha256:' + hashlib.file_digest(p.open('rb'), 'sha256').hexdigest(), p.stat().st_size)
         for p in Path(root).iterdir()}
uploaded = {a['name']: (a['digest'], a['size']) for a in remote['assets'] if a['state']=='uploaded'}
if (phase not in ('draft','published') or remote.get('prerelease') is not False or remote['draft'] is not (phase=='draft') or
        remote['tag_name'] != tag or remote['target_commitish'] != commit or
        len(remote['assets']) != 4 or len(files) != 4 or files != uploaded):
    sys.exit('Release metadata or asset bytes differ. Inspect the release before proceeding.')
print('Checked release', tag, phase)
