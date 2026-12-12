"""Build a host-native release and switch the two existing listeners together.

Run via restart.sh. Never print or persist PM2's process list (contains secrets).
Only touch processes with matching numeric IDs, names and installation paths.
"""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import time
from urllib.parse import urlsplit


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def command(args, env=None, capture=False):
    result = subprocess.run(args, env=env, check=True, text=True,
                            stdout=subprocess.PIPE if capture else None)
    return result.stdout.strip() if capture else None


def snapshot(binary, env, data):
    backups = data / 'backups'
    require(not backups.is_symlink(), 'Refusing a symlinked backups directory')
    existing = set(backups.iterdir()) if backups.exists() else set()
    result = command([binary, 'backup-database'], env, capture=True)
    saved = Path(result)
    require(saved.parent == backups and saved not in existing and saved.resolve() == saved
            and saved.is_dir() and saved.stat().st_uid == os.geteuid()
            and saved.stat().st_dev == data.stat().st_dev,
            'Unexpected snapshot directory')
    saved.chmod(0o700)
    for name in ('gallery.db', 'config.json'):
        original, copy = data / name, saved / name
        if not original.exists() and name == 'config.json':
            continue
        require(copy.is_file() and not copy.is_symlink() and not copy.samefile(original),
                'Missing independent snapshot of ' + name)
        copy.chmod(0o600)
    if (data / 'config.json').exists():
        config = (saved / 'config.json').read_bytes()
        require(config == (data / 'config.json').read_bytes() and isinstance(json.loads(config), dict),
                'Configuration snapshot mismatch')
    db = sqlite3.connect((saved / 'gallery.db').as_uri() + '?immutable=1', uri=True)
    try:
        require(db.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
                and db.execute("SELECT 1 FROM sqlite_master WHERE type='table'").fetchone(),
                'SQLite snapshot failed verification')
    finally:
        db.close()
    print('Verified private backup:', saved, flush=True)
    return saved


def restore(data, saved):
    # The candidate is gone. Preserve its database and WAL together so any writes
    # received during verification remain recoverable. Never overwrite the backup.
    failed = saved / 'failed-release'
    failed.mkdir(mode=0o700)
    for name in ('gallery.db', 'config.json'):
        if (saved / name).is_file():
            shutil.copy(saved / name, failed / ('restore-' + name))
    for name in ('gallery.db-wal', 'gallery.db-shm', 'gallery.db-journal', 'gallery.db', 'config.json'):
        if (data / name).exists():
            (data / name).rename(failed / name)
    for name in ('gallery.db', 'config.json'):
        source = failed / ('restore-' + name)
        if source.exists():
            source.rename(data / name)
    print('Restored prior database and configuration. Failed release retained at', failed, flush=True)


def get(port, path, public_host=None):
    if public_host:
        conn = http.client.HTTPSConnection(public_host, port, timeout=10)
    else:
        conn = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
    try:
        conn.request('GET', path, headers={'Cache-Control': 'no-cache'})
        response = conn.getresponse()
        if response.status != 200:
            raise OSError(f'HTTP {response.status} on {port}{path}')
        return response.read()
    finally:
        conn.close()


def check_ports():
    # A surviving child or a process outside this PM2 instance must never be
    # left writing to the same storage while the candidate migrates it.
    for port in (3000, 3001):
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(('127.0.0.1', port))


def healthy(body, version, revision):
    result = json.loads(body)
    return isinstance(result, dict) and (
        result.get('status'), result.get('runtime'), result.get('version'),
        result.get('revision')) == ('ok', 'rust', version, revision)


def ready(version, revision, asset):
    for port in (3000, 3001):
        if not healthy(get(port, '/api/health'), version, revision):
            return False
        if asset not in get(port, '/'):
            return False
    return True


class Deployment:
    def __init__(self):
        self.source = Path.cwd()
        self.root = Path(os.environ['GALLERIA_INSTALL_DIR']).resolve(strict=True)
        self.releases = self.root / '.releases'
        self.revision = os.environ['GALLERIA_REVISION']
        require(re.fullmatch(r'[0-9a-f]{40,64}|local', self.revision), 'Invalid revision')
        self.public = None
        if os.environ.get('GALLERIA_VERIFY_URL'):
            url = urlsplit(os.environ['GALLERIA_VERIFY_URL'])
            require(url.scheme == 'https' and url.hostname and url.username is None
                    and not url.query and not url.fragment and url.path in ('', '/'),
                    'GALLERIA_VERIFY_URL must be an HTTPS origin')
            self.public = (url.hostname, url.port or 443)
        self.release = self.releases / (self.revision[:12] + '-' + secrets.token_hex(4))
        self.name = 'galleria-' + self.release.name
        self.binary = self.release / 'galleria'
        # PM2 passes its CLI environment to the child. Never pass CI credentials,
        # runner tracking variables, or an inherited PORT from a previous service.
        allowed = ('HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TZ', 'PATH', 'PM2_HOME',
                   'DATA_DIR', 'BIND_HOST', 'SSL_CERT_FILE', 'SSL_CERT_DIR')
        self.env = {key: os.environ[key] for key in allowed if key in os.environ}
        self.env.update(GALLERIA_INSTALL_DIR=str(self.root), GALLERIA_ROOT=str(self.root),
                        PORT='3000', BACKEND_PORT='3001')

    def pm2(self, *args):
        return command(['pm2', *map(str, args)], self.env, capture=True)

    def verify_public(self):
        if not self.public:
            return
        host, port = self.public
        for attempt in range(12):
            try:
                body = get(port, '/api/health?release=' + self.revision, host)
                if healthy(body, self.version, self.revision):
                    print('Verified public revision on', host, flush=True)
                    return
            except (OSError, http.client.HTTPException, ValueError):
                pass
            print('Waiting for public revision, attempt', attempt + 1, flush=True)
            time.sleep(5)
        raise RuntimeError('Public health check did not confirm the new revision')

    def owned(self):
        result = {}
        for app in json.loads(self.pm2('jlist')):
            name = app['name']
            meta = app['pm2_env']
            cwd = Path(meta.get('pm_cwd', '')).resolve()
            if name in ('backend', 'frontend'):
                require(cwd == self.root / name, 'PM2 name conflict for ' + name)
            elif re.fullmatch(r'galleria-(?:[a-f0-9]{12}|local)-[a-f0-9]{8}', name):
                expected = self.releases / name[len('galleria-'):] / 'galleria'
                if cwd != self.root:
                    continue
                require(meta.get('pm_exec_path') == str(expected), 'PM2 executable mismatch')
            else:
                continue
            require(name not in result and isinstance(app.get('pm_id'), int),
                    'Ambiguous PM2 process: ' + name)
            result[name] = (app['pm_id'], meta.get('status'), meta.get('DATA_DIR'))
        return result

    def server_binary(self):
        prebuilt = os.environ.get('GALLERIA_BINARY')
        if prebuilt:
            artifact = Path(prebuilt)
            expected = os.environ.get('GALLERIA_SHA256', '')
            require(artifact.is_file() and not artifact.is_symlink() and
                    re.fullmatch(r'[a-f0-9]{64}', expected) and
                    hashlib.sha256(artifact.read_bytes()).hexdigest() == expected,
                    'Unverified Galleria executable')
            return artifact
        command(['cargo', 'build', '--manifest-path', 'backend/Cargo.toml',
                 '--locked', '--release', '--bin', 'galleria'])
        return Path('backend/target/release/galleria')

    def build(self):
        binary = self.server_binary()
        command(['npm', 'ci', '--include=dev', '--no-audit', '--no-fund'])
        command(['npm', 'run', 'build'])
        require(not self.releases.is_symlink(), 'Refusing a symlinked release directory')
        self.release.mkdir(mode=0o700, parents=True)
        shutil.copyfile(binary, self.binary)
        self.binary.chmod(0o700)
        # Catch an incompatible architecture or glibc before touching the active processes.
        command([self.binary, '--version'], self.env)
        shutil.copy('ecosystem.local.cjs', self.release / 'ecosystem.config.cjs')
        for item in ('frontend/dist', 'backend/public', 'config/icons'):
            shutil.copytree(item, self.release / item)
        shutil.copy('config/config.defaults.json', self.release / 'config/config.defaults.json')
        for item in ('.env', 'backend/.env'):
            if (self.root / item).is_file():
                (self.release / item).symlink_to(self.root / item)
        index = (self.release / 'frontend/dist/index.html').read_bytes()
        match = re.search(rb'src="(/assets/[^"]+\.js)"', index)
        require(match and (self.release / 'frontend/dist' / match[1].decode()[1:]).is_file(),
                'Missing SPA entry bundle')
        self.asset = match[1]
        manifest = Path('backend/Cargo.toml').read_text()
        self.version = re.search(r'^version\s*=\s*"([^"]+)"', manifest, re.M)[1]

    def deploy(self):
        self.pm2('ping')
        old = self.owned()
        require(all(status == 'online' for _, status, _ in old.values()),
                'Resolve inactive Galleria processes before deploying')
        if 'backend' in old or 'frontend' in old:
            require(set(old) == {'backend', 'frontend'} and self.source != self.root,
                    'Migration requires both Node services and a separate build checkout')
        else:
            require(len(old) <= 1, 'Multiple active Galleria releases')
        self.build()
        data = Path(command([self.binary, 'data-dir'], self.env, capture=True))
        require(data.is_absolute(), 'Expected an absolute data path')
        data = data.resolve()
        for _, _, previous_data in old.values():
            if previous_data:
                require((self.root / previous_data).resolve() == data,
                        'DATA_DIR differs from the running installation')
        for name in ('gallery.db', 'config.json'):
            require(not (data / name).is_symlink(), 'Unexpected symlink: ' + name)
        has_database = (data / 'gallery.db').is_file()
        require(has_database or (not old and not (data / 'config.json').exists()),
                'Refusing to start an existing installation without its database')
        require(not old or (data / 'config.json').is_file(),
                'Refusing to replace a running installation without its configuration')
        (data / 'logs').mkdir(mode=0o700, parents=True, exist_ok=True)
        self.env.update(GALLERIA_ROOT=str(self.release), DATA_DIR=str(data))
        require(self.owned() == old, 'PM2 state changed during build')
        saved = None
        started = False
        try:
            for proc_id, _, _ in old.values():
                self.pm2('stop', proc_id)
            stopped = self.owned()
            require(stopped == {name: (pid, 'stopped', path) for name, (pid, _, path) in old.items()},
                    'Previous workers did not stop cleanly')
            check_ports()
            if has_database:
                saved = snapshot(self.binary, self.env, data)
            started = True
            self.pm2('start', self.release / 'ecosystem.config.cjs')
            for _ in range(30):
                try:
                    current = self.owned().get(self.name)
                    if current and current[1] == 'online' and ready(self.version, self.revision, self.asset):
                        break
                except (OSError, http.client.HTTPException, ValueError):
                    pass
                time.sleep(1)
            else:
                raise RuntimeError('Galleria failed the local health and SPA checks')
            self.verify_public()
        except BaseException:
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            signal.signal(signal.SIGINT, signal.SIG_IGN)
            print('Deployment failed. Restoring the previous services.', file=sys.stderr)
            candidate = self.owned().get(self.name)
            if candidate:
                self.pm2('delete', candidate[0])
            require(self.name not in self.owned(), 'Candidate still running, refusing live restore')
            if started and saved:
                check_ports()
                restore(data, saved)
            for name, process in old.items():
                current = self.owned().get(name)
                require(current and current[0] == process[0], 'Previous PM2 definition changed')
                if current[1] != 'online':
                    # No --update-env. Reuse the exact previous PM2 environment.
                    self.pm2('restart', current[0])
            require(self.owned() == old, 'Previous services did not return to their original state')
            raise
        for name, process in old.items():
            current = self.owned().get(name)
            require(current and current[:2] == (process[0], 'stopped'), 'Previous PM2 process changed')
            self.pm2('delete', current[0])
        self.pm2('save')
        print('Verified Galleria', self.version, self.revision, 'on ports 3000 and 3001:', self.release)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    Deployment().deploy()
