"""Build the Windows x64 application and a single per-user NSIS installer."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

DESKTOP = Path(__file__).resolve().parents[1]
STAGE = DESKTOP / 'rc4'
SRC = STAGE / 'native'
WIN = STAGE / 'windows'
read = lambda path: json.loads(path.read_text(encoding='utf-8'))
versions = read(STAGE / 'components.json')
version = read(DESKTOP / 'package.json')['version']
components = read(DESKTOP / 'pangea.components.json')
assets = {**read(WIN / 'runtime-lock.json'), 'python': components['python']}
plugins = [p for p in read(SRC / 'package.json')['dependencies'] if p.startswith('dsh-pangea')]
exclude = {'.git', '.instances', '.env', '.DS_Store', '.npmrc', '.ssh', '__pycache__', '.config', 'auth.json', 'credentials.json'}


def check(ok, message):
    if not ok:
        raise RuntimeError(message)


def sha(file):
    h = hashlib.sha256()
    with file.open('rb') as stream:
        for part in iter(lambda: stream.read(2**20), b''):
            h.update(part)
    return h.hexdigest()


def run(cwd, *command, **overrides):
    subprocess.run(command, cwd=cwd, check=True, env={**os.environ, **overrides})


def copy(source, target):
    check(not source.is_symlink(), f'Unexpected link: {source}')
    if source.is_dir():
        for file in sorted(source.iterdir()):
            check(file.name not in exclude and file.name != 'node_modules', f'Unexpected input: {file}')
            copy(file, target / file.name)
    else:
        check(source.is_file() and not target.exists(), f'Missing or duplicate: {source}')
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)


def extract(archive, root, selected=None):
    with zipfile.ZipFile(archive) as files:
        for item in files.infolist():
            if item.is_dir() or (selected and item.filename not in selected):
                continue
            path = Path(item.filename)
            check(not path.is_absolute() and '..' not in path.parts and not re.search(r'[:\\]', item.filename)
                  and not item.external_attr >> 16 & 0o170000 == 0o120000, 'Unsafe archive member')
            # No pip or standalone command wrappers in this embedded interpreter.
            if archive.suffix == '.whl' and path.parts[0].endswith('.data') and path.parts[1]=='scripts':
                continue
            check('.data/' not in item.filename or archive.suffix != '.whl', 'Review non-library wheel')
            out = root / path.name if selected else root / path
            out.parent.mkdir(parents=True, exist_ok=True)
            with files.open(item) as src, out.open('xb') as dst:
                shutil.copyfileobj(src, dst)


def fetch(cache, offline):
    paths = {}
    for name, meta in assets.items():
        path = cache / meta['url'].split('/')[-1]
        if not path.exists() and not offline:
            run(cache, 'curl', '--proto', '=https', '--proto-redir', '=https', '-fsSL', '--retry', '2',
                '--remove-on-error', '-o', path, meta['url'])
        check(path.is_file() and sha(path) == meta['sha256'], 'Missing or mismatched runtime: ' + name)
        paths[name] = path
    check(read(DESKTOP / 'node_modules/electron/checksums.json')[paths['electron'].name] == sha(paths['electron']),
          'Unexpected Electron build')
    check(versions['node'] in paths['node'].name and versions['electron'] in paths['electron'].name, 'Version drift')
    return paths


def python_packages(tmp, cache, dest, offline):
    lock = components['pythonRequirements']
    req = DESKTOP / lock['file']
    check(sha(req) == lock['sha256'], 'Python lock mismatch')
    wheels = tmp / 'wheels'
    local = cache / 'wheels'
    local.mkdir(exist_ok=True)
    run(tmp, sys.executable, '-m', 'pip', '--isolated', '--disable-pip-version-check', 'download',
        '--only-binary=:all:', '--require-hashes', '--no-deps', '--platform', 'win_amd64', '--implementation', 'cp',
        '--python-version', '3.12', '--abi', 'cp312', '--find-links', local, *(['--no-index'] if offline else []),
        '-r', req, '-d', wheels)
    names = set()
    for wheel in sorted(wheels.glob('*.whl')):
        check(wheel.name.endswith(('win_amd64.whl', 'none-any.whl')), 'Wrong wheel target')
        extract(wheel, dest / 'Lib/site-packages')
        names.add(wheel.name.split('-')[0])
        if not (local / wheel.name).exists():
            copy(wheel, local / wheel.name)
    check({'langgraph', 'pydantic_core', 'tree_sitter_c', 'pillow'} <= names, 'Incomplete Python payload')
    # Embedded Python ignores PYTHONPATH. Use the immutable agent code, not
    # an arbitrary cwd or the source tree copied from a legacy user profile.
    (dest / 'python312._pth').write_bytes(b'python312.zip\r\n.\r\nLib\\site-packages\r\n..\\agent\\src\r\nimport site\r\n')
    return len(names)


def install_modules(tmp, native, offline):
    build = tmp / 'npm'
    host = build / 'native'
    local = build / 'plugins'
    for name in plugins:
        src = (STAGE / 'plugins' / name).resolve()
        dst = local / name
        copy(src / 'package.json', dst / 'package.json')
        if name == 'dsh-pangea-product':
            files = [f.name for f in src.glob('*.js')] + ['cordis.patch.yml', 'tests/marker-mcp.mjs']
        elif name == 'dsh-pangea-acp':
            files = ['src', 'LICENSE.deepseek', 'package-lock.json']
        else:
            files = ['src', 'lib', 'cordis.patch.yml']
            if name == 'dsh-pangea-companion':
                files.extend(['vendor/tcpdump','vendor/pangea-verify','tests/fixtures/recovery-acp-peer.mjs'])
        for f in files:
            copy(src / f, dst / f)
    for file in ('package.json', 'package-lock.json'):
        copy(SRC / file, host / file)
    for cwd in (host,local / 'dsh-pangea-acp'):
        run(cwd, 'npm', 'ci', '--os=win32', '--cpu=x64', '--ignore-scripts', '--no-fund', '--no-audit',
            '--no-bin-links', *(['--offline'] if offline else []))
    run(DESKTOP, 'node', 'scripts/install-tool-sidebar.mjs', host)
    run(DESKTOP, 'node', 'scripts/install-wait-feedback.mjs', host)
    modules = host / 'node_modules'
    for name in plugins:
        link = modules / name
        check(link.is_symlink() and link.resolve() == local / name, 'Bad plugin link')
        link.unlink()
        (local / name).rename(link)
    # Only remove other targets and known upstream test credentials from the fresh installation.
    for location in ['node-pty/prebuilds', 'node-pty/third_party/conpty', '@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds']:
        for item in sorted((modules / location).rglob('*'), reverse=True):
            if item.is_dir() and item.name.startswith(('darwin-', 'linux-', 'win32-arm', 'win10-arm')):
                shutil.rmtree(item)
    for name in ['ssh2/test', 'ssh2/node_modules/cpu-features/test']:
        if (modules / name).is_dir():
            shutil.rmtree(modules / name)
    modules.rename(native / 'node_modules')


def assemble(tmp, tree, args):
    run(DESKTOP,'node','scripts/rc4-inputs.mjs')
    files = fetch(args.cache, args.offline)
    rc = tree / 'rc4'
    native = rc / 'native'
    native.mkdir(parents=True)
    extract(files['node'], rc / 'node/bin', {f"node-v{versions['node']}-win-x64/{name}" for name in ['node.exe','LICENSE']})
    extract(files['electron'], native / '.vendor/electron')
    extract(files['python'], rc / 'runtime/python')
    extract(files['git'], rc / 'runtime/git')
    count = python_packages(tmp, args.cache, rc / 'runtime/python', args.offline)
    agent = rc / 'runtime/agent'
    for name in ['src','schemas','docs','pyproject.toml','.opencode/agents','.opencode/commands',
                 '.opencode/plugins','.opencode/package.json','.opencode/package-lock.json']:
        copy(STAGE / 'runtime/agent' / name, agent / name)
    run(DESKTOP, 'node', 'scripts/product-agent-assets.mjs', STAGE / 'runtime/agent', agent)
    install_modules(tmp, native, args.offline)
    copy(DESKTOP / 'build/pangea-update-public-key.pem', native / 'update-public-key.pem')
    for f in ('installed-update.mjs','acp-settings.mjs','agent-path.mjs','agent-template.mjs','auto-resume.mjs','boot.mjs','csp-entry.mjs','desktop.mjs','desktop-identity.mjs','maintenance.mjs','host-worker.mjs','isolation.mjs','knowledge-env.cjs',
              'launcher.mjs','portable.mjs','probe.mjs','windows-host.mjs','package.json','web.patch.yml',
              'out/main/index.js','out/preload/index.cjs','checks/package.mjs','checks/business.mjs','checks/case/start.mjs',
              'tests/windows-host.test.mjs','tests/agent-template.test.mjs'):
        copy(SRC / f, native / f)
    for file in (SRC / 'checks').glob('*.cjs'):
        copy(file, native / 'checks' / file.name)
    run(DESKTOP, 'go', 'build', '-buildvcs=false','-trimpath','-ldflags=-s -w -H=windowsgui',
        '-o', tree / 'PANGEA.exe', WIN / 'launcher_windows.go', WIN / 'project_git.go', WIN / 'agent_profile.go', GOOS='windows', GOARCH='amd64',
        CGO_ENABLED='0', GOPROXY='off', GOTOOLCHAIN='local')
    copy(tree / 'PANGEA.exe', tree / 'PANGEA-Check.exe')
    copy(WIN / 'README.md', tree / 'README.md')
    copy(DESKTOP / 'LICENSE', tree / 'LICENSE')
    build_commit = subprocess.check_output(['git','rev-parse','HEAD'], cwd=DESKTOP, text=True).strip()
    check(re.fullmatch('[0-9a-f]{40}', build_commit), 'Cannot determine desktop revision')
    (tree / 'versions.json').write_text(json.dumps(dict(versions, version=version, buildCommit=build_commit, profile='installed', platform='win32-x64', assets=assets,
        signed=False, wheels=count, source='isolated working trees'),indent=2)+'\n')
    # Run the package's own resolution checks via the build Node. Never load a
    # Windows native addon on the build machine.
    run(native, 'node', '--input-type=module', '-e', """
      import {createRequire} from 'node:module'
      import {readFileSync} from 'node:fs'
      import {adaptEntry} from './csp-entry.mjs'
      const acp = createRequire(import.meta.resolve('dsh-pangea-acp'))
      acp.resolve('@agentclientprotocol/sdk/dist/schema/zod.gen.js')
      await import('dsh-pangea-acp')
      const {installDesktopAgents} = await import('dsh-pangea-acp/desktop')
      if (typeof installDesktopAgents !== 'function') throw Error('Missing desktop ACP adapter')
      const {installProjectGitProfile} = await import('dsh-pangea-companion/project-git')
      if (typeof installProjectGitProfile !== 'function') throw Error('Missing desktop Git adapter')
      for(const name of Object.keys(JSON.parse(readFileSync('package.json')).dependencies))
        if(name.startsWith('dsh-pangea')) import.meta.resolve(name)
      adaptEntry(readFileSync('node_modules/@deepseek-ai/dsh-web-frontend/dist/assets/index-DhwETCdw.js'))
    """)


def verify(tree):
    required = ['versions.json','rc4/native/desktop-identity.mjs','rc4/native/maintenance.mjs','rc4/native/knowledge-env.cjs','rc4/native/update-public-key.pem','rc4/native/installed-update.mjs','PANGEA.exe','PANGEA-Check.exe','rc4/node/bin/node.exe','rc4/runtime/python/python.exe','rc4/runtime/git/cmd/git.exe',
        'rc4/native/.vendor/electron/electron.exe','rc4/native/.vendor/electron/resources/default_app.asar',
        'rc4/runtime/agent/src/pangea_agent/cli/main.py','rc4/native/node_modules/@vscode/ripgrep-win32-x64/bin/rg.exe',
        'rc4/native/node_modules/dsh-pangea-companion/vendor/pangea-verify/bin/cli.mjs',
        'rc4/native/node_modules/dsh-pangea-acp/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node',
        'rc4/native/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node']
    check(versions['profile'] == 'fresh', 'Wrong product profile')
    base = tree / 'rc4/native'
    dependencies = base / 'node_modules'
    check(read(dependencies/'@deepseek-ai/dsh/package.json')['version'] == versions['dsh'], 'Unexpected DSH version')
    check((dependencies/'dsh-pangea-acp/src/service.js').is_file(), 'Missing PANGEA ACP')
    check(not (dependencies/'@deepseek-ai/dsh-subagent-acp').exists(), 'Legacy ACP present')
    check(not list(base.glob('profile-upgrade*')) and not list((base/'checks').glob('upgrade*')), 'Legacy import in fresh install')
    check(sha(tree/'PANGEA.exe') == sha(tree/'PANGEA-Check.exe'), 'Check entry drift')
    for name in required:
        check((tree / name).is_file(), 'Missing '+name)
    seen, hashes, pe_count = set(), {}, 0
    for file in sorted(tree.rglob('*')):
        path = file.relative_to(tree)
        name = path.as_posix()
        check(not file.is_symlink() and name.casefold() not in seen, 'Link or case collision: '+name)
        seen.add(name.casefold())
        check(not any(s in exclude or re.search(r'[:*?"<>|\\]|[ .]$|^(con|nul|aux|prn|lpt\d|com\d)(\.|$)',s,re.I)
                      for s in path.parts), 'Unsafe name: '+name)
        if file.is_dir():
            continue
        check(file.suffix not in {'.dylib','.pyc','.so'} and len(name)<225, 'Foreign or long path: '+name)
        if file.suffix.lower() in {'.node','.exe','.dll','.pyd'}:
            with file.open('rb') as stream:
                hdr = stream.read(64)
                stream.seek(int.from_bytes(hdr[60:64],'little'))
                pe = stream.read(6)
            check(hdr[:2]==b'MZ' and pe[:4]==b'PE\0\0','Not a PE file: '+name)
            # MinGit/SSH include helper programs; MSIL assemblies can also identify as i386.
            compatible = file.suffix.lower()=='.dll' or name.endswith('ssh2/util/pagent.exe') or '/git/' in name
            check(pe[4:]==b'\x64\x86' or (compatible and pe[4:]==b'\x4c\x01'), 'Wrong CPU: '+name)
            pe_count += 1
        hashes[name] = sha(file)
    print('Payload files',len(hashes),'PE files',pe_count,'max relative path',max(map(len,hashes)),flush=True)
    return hashes


def installer(tree, hashes, output):
    check(re.fullmatch(r'(?:0|[1-9][0-9]{0,4})(?:[.](?:0|[1-9][0-9]{0,4})){2}', version)
          and all(int(field) <= 65535 for field in version.split('.')), 'Invalid Windows version')
    name = f'PANGEA-Desktop-Setup-{version}-x64.exe'
    target = output / name
    # Only Setup.exe goes to users. Keep the internal archive private and
    # bind its digest and the trusted release key into the native manager.
    with tempfile.TemporaryDirectory(dir=output) as scratch:
        archive = Path(scratch) / 'payload.zip'
        manager = Path(scratch) / 'manager.exe'
        motion = Path(scratch) / 'motion.bmp'
        run(DESKTOP, 'node', 'scripts/render-update-motion.mjs', str(motion))
        check(motion.stat().st_size == 54 + 480 * 192 * 3 * 80, 'Unexpected update animation layout')
        with zipfile.ZipFile(archive,'x',zipfile.ZIP_DEFLATED,compresslevel=3) as out:
            for item in ['SHA256SUMS',*hashes]:
                out.write(tree/item,'PANGEA/'+item)
        with zipfile.ZipFile(archive) as packed:
            check(len(packed.infolist())==1+len(hashes),'Archive count mismatch')
            # Round each extracted file up to a 4 KiB cluster. Setup must also
            # have room for its temporary archive and the launcher/uninstaller.
            unpacked = sum((f.file_size + 4095) // 4096 * 4096 for f in packed.infolist())
            for item,digest in hashes.items():
                check(hashlib.sha256(packed.read('PANGEA/'+item)).hexdigest()==digest,'Archive hash mismatch: '+item)
        key = base64.b64encode((DESKTOP / 'build/pangea-update-public-key.pem').read_bytes()).decode('ascii')
        flags = (f'-s -w -H=windowsgui -X main.setupVersion={version} '
                 f'-X main.payloadHash={sha(archive)} -X main.trustedKey={key}')
        run(WIN/'manager','go','build','-buildvcs=false','-trimpath','-ldflags='+flags,'-o',manager,'.',
            GO111MODULE='off', GOOS='windows', GOARCH='amd64', CGO_ENABLED='0', GOPROXY='off', GOTOOLCHAIN='local')
        run(WIN,'makensis','-WX','-DVERSION='+version,'-DOUTPUT='+str(target),
            '-DICON='+str(DESKTOP/'build/icon.ico'),'-DMANAGER='+str(manager),'-DMOTION='+str(motion),
            '-DPROGRAM_MB='+str((unpacked + 2 * manager.stat().st_size) // 1048576 + 8),
            '-DTEMP_MB='+str((archive.stat().st_size + manager.stat().st_size + motion.stat().st_size) // 1048576 + 4),
            '-DPAYLOAD='+str(archive),'setup.nsi')
        check(archive.stat().st_size < target.stat().st_size < 2**31, 'Unexpected installer size')
    receipt = sha(target)+'  '+name+'\n'
    (output/'SHA256SUMS').write_text(receipt)
    print(receipt,flush=True)


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    parent = DESKTOP.parent / 'artifacts'
    parser.add_argument('--out', type=Path)
    parser.add_argument('--cache',type=Path,default=parent/'downloads')
    parser.add_argument('--offline',action='store_true')
    args=parser.parse_args()
    if args.out is None:
        import time
        args.out = parent / ('win-x64-' + str(time.time_ns()))
    args.out=args.out.resolve()
    print('Package output', args.out, flush=True)
    args.cache=args.cache.resolve()
    for root in (args.out,args.cache):
        check(DESKTOP not in root.parents and root!=DESKTOP,'Use separate output/cache directories')
    args.cache.mkdir(parents=True,exist_ok=True)
    args.out.mkdir(parents=True,exist_ok=False)
    tree=args.out/'win-unpacked'
    with tempfile.TemporaryDirectory(dir=args.out) as tmp:
        assemble(Path(tmp),tree,args)
    hashes=verify(tree)
    (tree/'SHA256SUMS').write_text(''.join(digest+'  '+name+'\n' for name,digest in hashes.items()))
    installer(tree, hashes, args.out)


if __name__=='__main__':
    main()
