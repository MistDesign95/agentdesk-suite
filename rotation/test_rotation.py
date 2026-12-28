"""Offline lifecycle test using a temporary directory."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


class Rotation(unittest.TestCase):
    def test_review(self):
        with TemporaryDirectory() as tmp:
            def run(*args, ok=True):
                exe = Path(__file__).with_name('manage.py')
                result = subprocess.run([sys.executable, '-X', 'utf8', exe, '--dir', tmp, *args],
                                        capture_output=True, encoding='utf-8', timeout=10)
                if not ok:
                    self.assertNotEqual(0, result.returncode)
                    return
                self.assertEqual(0, result.returncode, result.stderr)
                return json.loads(result.stdout)
            self.assertFalse(run('review')['entries'])
            scope = dict(channel='sample', version='1', renderer='local')
            db = dict(introduced_at='2000-01-01', retired_scopes=[],
                      modules=[dict(name='example', entries=[
                          dict(id=v, scope=scope, status='active') for v in ['one', 'two']])])
            registry = Path(tmp) / 'registry.json'
            registry.write_text(json.dumps(db), encoding='utf8')
            args = ['record-use', '--project', 'a', '--skill', 'example', '--id', 'one',
                    '--agent', 'writer', '--result', 'ok', '--evidence', 'local']
            run(*args)
            run(*args, ok=False)
            for p in ['a', 'b', 'c']:
                run('complete-project', '--project', p, '--skills', 'example', '--evidence', 'local')
            self.assertFalse(run('review')['entries'][1]['archive_candidate'])
            db['retired_scopes'] = [dict(scope=scope)]
            registry.write_text(json.dumps(db), encoding='utf8')
            self.assertEqual([False, True], [e['archive_candidate'] for e in run('review')['entries']])
            self.assertEqual(db, json.loads(registry.read_text(encoding='utf8')))


if __name__ == '__main__':
    unittest.main()
