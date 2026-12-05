"""Job lifecycle checks; no external models or credentials are used."""
import importlib
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient


class JobTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.environment = patch.dict(os.environ, {'RESEARCH_DATA_DIR': self.directory.name, 'RESEARCH_TOKEN': 'x' * 40})
        self.environment.start()
        import server
        self.server = importlib.reload(server)
        self.client = TestClient(self.server.app)
        self.client.__enter__()
        self.headers = {'Authorization': 'Bearer ' + 'x' * 40}
        self.body = {'userId': 'alice', 'chatId': 'chat', 'requestId': 'request', 'query': 'Question',
                     'models': {role: {'model': role, 'baseUrl': 'http://proxy/v1'} for role in ['planner', 'researcher', 'verifier', 'writer']}}

    def tearDown(self):
        self.client.__exit__(None, None, None)
        self.environment.stop()
        self.directory.cleanup()

    def start(self):
        # Keep a real child alive, so Stop exercises process-group termination.
        original = self.server.subprocess.Popen
        def launch(command, **kwargs):
            return original([command[0], '-c', 'import time; time.sleep(30)', command[-1]], **kwargs)
        with patch.object(self.server.subprocess, 'Popen', side_effect=launch):
            return self.client.post('/jobs', json=self.body, headers=self.headers)

    def test_auth_ownership_idempotency_and_cancellation(self):
        self.assertEqual(self.client.post('/jobs', json=self.body).status_code, 401)
        started = self.start()
        self.assertEqual(started.status_code, 200)
        job = started.json()['id']
        scope = '?user_id=alice&chat_id=chat'
        self.assertEqual(self.client.get(f'/jobs/{job}?user_id=bob&chat_id=chat', headers=self.headers).status_code, 404)
        duplicate = self.client.post('/jobs', json=self.body, headers=self.headers)
        self.assertEqual(duplicate.json()['id'], job)
        conflict = self.client.post('/jobs', json={**self.body, 'query': 'Different'}, headers=self.headers)
        self.assertEqual(conflict.status_code, 409)
        self.assertNotIn('models', duplicate.json())
        cancelled = self.client.delete('/requests' + scope + '&request_id=request', headers=self.headers)
        self.assertEqual(cancelled.json()['status'], 'cancelled')
        for _ in range(50):
            if not (Path(self.directory.name) / job / 'input.json').exists():
                break
            time.sleep(.02)
        self.assertFalse((Path(self.directory.name) / job / 'input.json').exists())
        # Completion supervision must never turn a cancelled job into success/error.
        self.assertEqual(self.client.get('/jobs/' + job + scope, headers=self.headers).json()['status'], 'cancelled')

    def test_conversation_reaches_the_research_process(self):
        self.body['conversation'] = 'User: Which apps summarise books?'
        job = self.start().json()['id']
        sent = json.loads((self.server.job_path(job) / 'input.json').read_text())
        self.assertEqual(sent['conversation'], self.body['conversation'])
        self.client.delete('/requests?user_id=alice&chat_id=chat&request_id=request', headers=self.headers)

    def test_stop_before_creation_blocks_a_late_post_and_scopes_ownership(self):
        self.client.delete('/requests?user_id=alice&chat_id=chat&request_id=request', headers=self.headers)
        with patch.object(self.server.subprocess, 'Popen') as launch:
            response = self.client.post('/jobs', json=self.body, headers=self.headers)
            self.assertEqual(response.json()['status'], 'cancelled')
            launch.assert_not_called()
        response = self.client.delete('/requests?user_id=alice&chat_id=other&request_id=request', headers=self.headers)
        self.assertEqual(response.status_code, 404)

    def test_resume_binds_new_request_to_same_job_and_stop_uses_that_binding(self):
        job = self.start().json()['id']
        with patch.object(self.server.subprocess, 'Popen') as launch:
            resumed = self.client.post('/jobs', json={k: v for k, v in {**self.body, 'requestId': 'resume-request', 'query': 'resume', 'jobId': job}.items() if k != 'models'}, headers=self.headers)
            self.assertEqual(resumed.json()['id'], job)
            launch.assert_not_called()
        response = self.client.delete('/requests?user_id=alice&chat_id=chat&request_id=resume-request', headers=self.headers)
        self.assertEqual(response.json()['status'], 'cancelled')

    def test_stop_before_resume_acknowledgment_stops_the_existing_job(self):
        job = self.start().json()['id']
        response = self.client.delete('/requests?user_id=alice&chat_id=chat&request_id=resume-request&job_id=' + job, headers=self.headers)
        self.assertEqual(response.json()['id'], job)
        self.assertEqual(response.json()['status'], 'cancelled')

    def test_restart_cleans_terminal_and_unindexed_credentials_and_preserves_newlines(self):
        job = self.start().json()['id']
        self.client.__exit__(None, None, None)
        folder = Path(self.directory.name) / job
        (folder / 'input.json').write_text('private credentials')
        orphan = Path(self.directory.name) / 'orphan'
        orphan.mkdir()
        (orphan / 'input.json').write_text('private credentials')
        (folder / 'report.md').write_bytes(b'Exact\r\nwriter\r\noutput')
        (folder / 'summary.json').write_text('{}')
        with self.server.database() as db:
            db.execute("UPDATE jobs SET status='complete' WHERE id=?", (job,))
        self.client.__enter__()
        self.assertFalse((folder / 'input.json').exists())
        self.assertFalse((orphan / 'input.json').exists())
        result = self.client.get('/jobs/latest?user_id=alice&chat_id=chat', headers=self.headers).json()
        self.assertEqual(result['report'], 'Exact\r\nwriter\r\noutput')

    def test_restart_preserves_completed_reports_and_marks_orphans(self):
        job = self.start().json()['id']
        self.client.__exit__(None, None, None)
        # Simulate an unclean old process record, alongside durable finished data.
        with self.server.database() as db:
            db.execute("UPDATE jobs SET status='running',pid=NULL WHERE id=?", (job,))
        self.client.__enter__()
        result = self.client.get('/jobs/latest?user_id=alice&chat_id=chat', headers=self.headers).json()
        self.assertEqual(result['status'], 'interrupted')
        folder = Path(self.directory.name) / job
        (folder / 'report.md').write_text('Exact saved report')
        (folder / 'summary.json').write_text(json.dumps({'sources': []}))
        with self.server.database() as db:
            db.execute("UPDATE jobs SET status='complete' WHERE id=?", (job,))
        self.client.__exit__(None, None, None)
        self.client.__enter__()
        result = self.client.get('/jobs/latest?user_id=alice&chat_id=chat', headers=self.headers).json()
        self.assertEqual(result['report'], 'Exact saved report')


if __name__ == '__main__':
    unittest.main()
