"""Isolated deployment regressions. No real PM2, builds or HTTP connections."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location('deploy', Path(__file__).with_name('deploy-native.py'))
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.data = self.root / 'production data'
        self.data.mkdir()
        self.db = self.data / 'gallery.db'
        with sqlite3.connect(self.db) as db:
            db.execute('CREATE TABLE albums(name TEXT)')
            db.execute("INSERT INTO albums VALUES ('old')")
        db.close()
        self.config = self.data / 'config.json'
        self.config.write_text('{"site":"before"}')
        self.revision = 'a' * 40
        self.asset = b'/assets/index-ABCDEF.js'
        self.apps = [
            dict(name=name, pm_id=i, pm2_env=dict(pm_cwd=str(self.root / name),
                 status='online', DATA_DIR=str(self.data)))
            for i, name in enumerate(('backend', 'frontend', 'galleria-website'), 4)
        ]
        self.events = []
        with patch.dict(os.environ, dict(GALLERIA_INSTALL_DIR=str(self.root),
                        GALLERIA_VERIFY_URL='https://photos.example.test',
                        GALLERIA_REVISION=self.revision, GITHUB_TOKEN='must-not-pass')):
            self.runbook = deploy.Deployment()
        self.runbook.build = self.build
        self.runbook.pm2 = self.pm2
        for sig in (signal.SIGTERM, signal.SIGINT):
            self.addCleanup(signal.signal, sig, signal.getsignal(sig))

    def test_prebuilt_binary_requires_same_run_digest(self):
        artifact = self.root / 'galleria'
        artifact.write_bytes(b'built binary')
        expected = deploy.hashlib.sha256(artifact.read_bytes()).hexdigest()
        with patch.dict(os.environ, dict(GALLERIA_BINARY=str(artifact), GALLERIA_SHA256=expected)):
            self.assertEqual(self.runbook.server_binary(), artifact)
            artifact.write_bytes(b'changed')
            with self.assertRaisesRegex(RuntimeError, 'Unverified'):
                self.runbook.server_binary()
            artifact.unlink()
            artifact.symlink_to(self.db)
            with self.assertRaisesRegex(RuntimeError, 'Unverified'):
                self.runbook.server_binary()

    def build(self):
        self.events.append('build')
        self.runbook.release.mkdir(parents=True)
        self.runbook.version = '1.3.0'
        self.runbook.asset = self.asset

    def command(self, args, env, capture):
        self.assertTrue(capture)
        self.assertNotIn('GITHUB_TOKEN', env)
        self.events.append(args[1])
        if args[1] == 'data-dir':
            return str(self.data)
        self.assertEqual(args[1], 'backup-database')
        self.snapshot = self.data / 'backups' / 'snapshot'
        self.snapshot.mkdir(parents=True)
        for file in (self.db, self.config):
            shutil.copyfile(file, self.snapshot / file.name)
        if self.bad_snapshot:
            (self.snapshot / 'config.json').write_text('{}')
        return str(self.snapshot)

    def pm2(self, action, arg=None):
        if action == 'jlist':
            return json.dumps(self.apps)
        if action == 'start':
            self.assertEqual(arg, self.runbook.release / 'ecosystem.config.cjs')
            self.apps.append(dict(name=self.runbook.name, pm_id=20, pm2_env=dict(
                pm_cwd=str(self.root), status='online', pm_exec_path=str(self.runbook.binary),
                DATA_DIR=str(self.data))))
            with sqlite3.connect(self.db) as db:
                db.execute("UPDATE albums SET name='new'")
            db.close()
            self.config.write_text('{"site":"after"}')
        elif action in ('delete', 'stop', 'restart'):
            app = next(app for app in self.apps if app['pm_id'] == arg)
            self.assertNotEqual(app['name'], 'galleria-website')
            if action == 'delete':
                self.apps.remove(app)
            else:
                app['pm2_env']['status'] = 'stopped' if action == 'stop' else 'online'
        self.events.append(action if arg is None or action == 'start' else f'{action} {arg}')

    def run_deploy(self, invalid=False, stale=False, stale_public=False, port_error=None):
        def get(port, path, host=None):
            if host:
                self.assertEqual((host, port), ('photos.example.test', 443))
                self.assertEqual(path, '/api/health?release=' + self.revision)
                self.events.append('public')
                if stale_public:
                    return '{"status":"ok"}'
            else:
                self.assertIn(port, [3000, 3001])
            if path == '/':
                return self.asset
            revision = 'wrong' if stale and port == 3001 else self.revision
            return json.dumps(dict(status='ok', runtime='rust', version='1.3.0', revision=revision))
        self.bad_snapshot = invalid
        with patch.object(deploy, 'command', self.command), patch.object(deploy, 'get', get), \
                patch.object(deploy, 'check_ports', side_effect=port_error), \
                patch.object(deploy.time, 'sleep'):
            self.runbook.deploy()

    def test_success(self):
        self.run_deploy()
        self.assertEqual(self.events, ['ping', 'build', 'data-dir', 'stop 4', 'stop 5',
                         'backup-database', 'start', 'public', 'delete 4', 'delete 5', 'save'])
        self.assertEqual(self.snapshot.stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.snapshot / 'config.json').stat().st_mode & 0o777, 0o600)

    def test_failed_port_restores_database_and_workers(self):
        with self.assertRaisesRegex(RuntimeError, 'local health'):
            self.run_deploy(stale=True)
        self.assertEqual(self.events[-3:], ['delete 20', 'restart 4', 'restart 5'])
        with sqlite3.connect(self.db) as db:
            self.assertEqual(db.execute('SELECT name FROM albums').fetchone(), ('old',))
        db.close()
        self.assertEqual(self.config.read_text(), '{"site":"before"}')
        self.assertEqual((self.snapshot / 'failed-release/config.json').read_text(), '{"site":"after"}')

    def test_bad_snapshot_does_not_start_candidate(self):
        with self.assertRaisesRegex(RuntimeError, 'snapshot mismatch'):
            self.run_deploy(invalid=True)
        self.assertNotIn('start', self.events)
        self.assertEqual(self.events[-2:], ['restart 4', 'restart 5'])

    def test_stale_public_site_rolls_back_to_prior_native_release(self):
        slug = 'bbbbbbbbbbbb-12345678'
        self.apps[:2] = [dict(name='galleria-' + slug, pm_id=8, pm2_env=dict(
            pm_cwd=str(self.root), status='online', DATA_DIR=str(self.data),
            pm_exec_path=str(self.root / '.releases' / slug / 'galleria')))]
        with self.assertRaisesRegex(RuntimeError, 'Public health'):
            self.run_deploy(stale_public=True)
        self.assertGreater(self.events.count('public'), 1)
        self.assertEqual(self.events[-2:], ['delete 20', 'restart 8'])
        self.assertEqual(self.config.read_text(), '{"site":"before"}')

    def test_name_conflict_never_touches_workers(self):
        self.apps[0]['pm2_env']['pm_cwd'] = '/elsewhere/backend'
        with self.assertRaisesRegex(RuntimeError, 'name conflict'):
            self.run_deploy()
        self.assertEqual(self.events, ['ping'])

    def test_unmanaged_listener_aborts_before_migration(self):
        with self.assertRaisesRegex(OSError, 'Address already in use'):
            self.run_deploy(port_error=OSError('Address already in use'))
        self.assertNotIn('backup-database', self.events)
        self.assertNotIn('start', self.events)
        self.assertEqual(self.events[-2:], ['restart 4', 'restart 5'])


if __name__ == '__main__':
    unittest.main(buffer=True)
