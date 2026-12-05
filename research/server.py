"""Private research worker. OvertChat owns authentication and canonical messages."""
import asyncio
from contextlib import asynccontextmanager, contextmanager
import hmac
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import time
import uuid

from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field

DATA = Path(os.environ.get('RESEARCH_DATA_DIR', '/data'))
DATA.mkdir(parents=True, exist_ok=True, mode=0o700)
DATA.chmod(0o700)
TOKEN = os.environ.get('RESEARCH_TOKEN', '')
if len(TOKEN) < 32:
    raise RuntimeError('Set RESEARCH_TOKEN to a private random token of at least 32 characters.')


@contextmanager
def database():
    db = sqlite3.connect(DATA / 'jobs.sqlite', timeout=20)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA journal_mode=WAL')
    db.execute('''CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, chat_id TEXT NOT NULL,
        request_id TEXT NOT NULL, query TEXT NOT NULL, status TEXT NOT NULL,
        stage TEXT NOT NULL, error TEXT, pid INTEGER, created REAL NOT NULL,
        UNIQUE(user_id, request_id))''')
    db.execute('''CREATE TABLE IF NOT EXISTS job_requests (
        user_id TEXT NOT NULL, chat_id TEXT NOT NULL, request_id TEXT NOT NULL,
        job_id TEXT, query TEXT, cancelled INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(user_id, request_id))''')
    try:
        with db:
            yield db
    finally:
        db.close()


def authorize(authorization: str = Header(default='')):
    if not hmac.compare_digest(authorization, 'Bearer ' + TOKEN):
        raise HTTPException(401, 'Unauthorized')


class Connection(BaseModel):
    model_config = ConfigDict(extra='forbid')
    model: str
    baseUrl: str
    apiKey: str | None = None
    headers: dict[str, str] = Field(default_factory=dict)


class Fallback(BaseModel):
    model_config = ConfigDict(extra='forbid')
    url: str
    headers: dict[str, str] = Field(default_factory=dict)


class Start(BaseModel):
    model_config = ConfigDict(extra='forbid')
    userId: str = Field(min_length=1, max_length=200)
    chatId: str = Field(min_length=1, max_length=200)
    requestId: str = Field(min_length=1, max_length=200)
    query: str = Field(min_length=1, max_length=30000)
    conversation: str = Field(default='', max_length=60000)
    models: dict[str, Connection] = Field(default_factory=dict)
    fallbacks: dict[str, Fallback] = Field(default_factory=dict)
    jobId: str | None = None


def job_path(job_id):
    # Only generated UUIDs enter filesystem paths, never user/chat identifiers.
    return DATA / str(uuid.UUID(job_id))


def owned(job_id, user_id, chat_id):
    with database() as db:
        row = db.execute('SELECT * FROM jobs WHERE id=? AND user_id=? AND chat_id=?',
                         (job_id, user_id, chat_id)).fetchone()
    if not row:
        raise HTTPException(404, 'Research job not found')
    return row


def state(row):
    result = {k: row[k] for k in ['id', 'status', 'stage', 'error']}
    folder = job_path(row['id'])
    progress = folder / 'progress.json'
    if row['status'] == 'running' and progress.exists():
        try:
            result['stage'] = json.loads(progress.read_text())['stage']
        except (ValueError, KeyError, OSError):
            pass
    if row['status'] == 'complete':
        result['report'] = (folder / 'report.md').read_bytes().decode('utf-8')
        result['trace'] = json.loads((folder / 'summary.json').read_text())
    return result


def stop_process(row):
    pid = row['pid']
    if not pid:
        return
    try:
        command = Path(f'/proc/{pid}/cmdline').read_bytes().decode().split('\0')
        if str(job_path(row['id']) / 'input.json') in command:
            os.killpg(pid, signal.SIGTERM)
    except (OSError, ProcessLookupError):
        pass


async def supervise(job_id, process, log):
    try:
        code = await asyncio.to_thread(process.wait, timeout=int(os.environ.get('RESEARCH_TIMEOUT_SECONDS', '2700')))
        folder = job_path(job_id)
        complete = code == 0 and (folder / 'report.md').is_file() and (folder / 'summary.json').is_file()
        with database() as db:
            db.execute("UPDATE jobs SET status=?, stage=?, error=?, pid=NULL WHERE id=? AND status='running'",
                       ('complete' if complete else 'error', 'Report ready' if complete else 'Research stopped',
                        None if complete else 'Research could not finish. See the private worker log.', job_id))
    except subprocess.TimeoutExpired:
        with database() as db:
            row = db.execute('SELECT * FROM jobs WHERE id=?', (job_id,)).fetchone()
            stop_process(row)
            db.execute("UPDATE jobs SET status='error',stage='Time limit reached',error='Research reached its time limit.',pid=NULL WHERE id=? AND status='running'", (job_id,))
        await asyncio.to_thread(process.wait)
    finally:
        log.close()
        # Credentials are not required to retrieve a finished/interrupted job.
        path = job_path(job_id) / 'input.json'
        path.unlink(missing_ok=True)


tasks = set()


@asynccontextmanager
async def lifespan(app):
    global loop
    loop = asyncio.get_running_loop()
    with database() as db:
        db.execute('INSERT OR IGNORE INTO job_requests (user_id,chat_id,request_id,job_id,query) SELECT user_id,chat_id,request_id,id,query FROM jobs')
        for row in db.execute("SELECT * FROM jobs WHERE status='running'").fetchall():
            stop_process(row)
            (job_path(row['id']) / 'input.json').unlink(missing_ok=True)
        db.execute("UPDATE jobs SET status='interrupted', stage='Worker restarted', error='Research was interrupted by a worker restart. Start a new request to retry.',pid=NULL WHERE status='running'")
    # No child from this server instance exists yet. Reconcile every private
    # input, including terminal rows and files left before a failed DB commit.
    for path in DATA.glob('*/input.json'):
        path.unlink(missing_ok=True)
    yield
    with database() as db:
        for row in db.execute("SELECT * FROM jobs WHERE status='running'").fetchall():
            stop_process(row)
        db.execute("UPDATE jobs SET status='interrupted',stage='Worker stopped',error='Research was interrupted. Start a new request to retry.',pid=NULL WHERE status='running'")
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


app = FastAPI(lifespan=lifespan, dependencies=[Depends(authorize)])


@app.get('/healthz')
def health():
    return {'engine': 'gpt-researcher', 'recursive': True}


@app.post('/jobs')
def start(body: Start):
    if body.query.lower() != 'resume' and set(body.models) != {'planner', 'researcher', 'verifier', 'writer'}:
        raise HTTPException(400, 'Configure all four research model roles.')
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        existing = db.execute('SELECT * FROM job_requests WHERE user_id=? AND request_id=?', (body.userId, body.requestId)).fetchone()
        if existing:
            if existing['chat_id'] != body.chatId or (existing['query'] is not None and existing['query'] != body.query):
                raise HTTPException(409, 'Research request ID already used')
            if existing['cancelled']:
                return {'id': existing['job_id'] or '', 'status': 'cancelled', 'stage': 'Cancelled', 'error': 'Research was cancelled.'}
            if body.query.lower() == 'resume' and existing['job_id'] != body.jobId:
                raise HTTPException(409, 'Research request belongs to a different job')
            return state(db.execute('SELECT * FROM jobs WHERE id=?', (existing['job_id'],)).fetchone())
        if body.query.lower() == 'resume':
            row = db.execute('SELECT * FROM jobs WHERE id=? AND user_id=? AND chat_id=?', (body.jobId, body.userId, body.chatId)).fetchone()
            if not row:
                raise HTTPException(404, 'No research job in this chat')
            db.execute('INSERT INTO job_requests VALUES (?,?,?,?,?,0)', (body.userId, body.chatId, body.requestId, row['id'], body.query))
            return state(row)
        if db.execute("SELECT COUNT(*) FROM jobs WHERE status='running'").fetchone()[0] >= int(os.environ.get('RESEARCH_MAX_JOBS', '2')):
            raise HTTPException(429, 'Research is busy. Try again when the current job finishes.')
        job_id = str(uuid.uuid4())
        folder = job_path(job_id)
        folder.mkdir(mode=0o700)
        input_path = folder / 'input.json'
        input_path.write_text(body.model_dump_json())
        input_path.chmod(0o600)
        db.execute('INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?,?,?)',
                   (job_id, body.userId, body.chatId, body.requestId, body.query, 'running', 'Starting research', None, None, time.time()))
        log = (folder / 'worker.log').open('w')
        try:
            process = subprocess.Popen([sys.executable, str(Path(__file__).with_name('engine.py')), str(input_path)],
                                       stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        except OSError:
            log.close()
            input_path.unlink(missing_ok=True)
            raise HTTPException(503, 'The research process could not start.')
        db.execute('UPDATE jobs SET pid=? WHERE id=?', (process.pid, job_id))
        db.execute('INSERT INTO job_requests VALUES (?,?,?,?,?,0)', (body.userId, body.chatId, body.requestId, job_id, body.query))
    # start runs in FastAPI's threadpool; schedule supervision on the main loop.
    loop.call_soon_threadsafe(schedule, job_id, process, log)
    return {'id': job_id, 'status': 'running', 'stage': 'Starting research', 'error': None}


def schedule(job_id, process, log):
    task = asyncio.create_task(supervise(job_id, process, log))
    tasks.add(task)
    task.add_done_callback(tasks.discard)


loop = None


@app.get('/jobs/latest')
def latest(user_id: str, chat_id: str):
    with database() as db:
        row = db.execute('SELECT * FROM jobs WHERE user_id=? AND chat_id=? ORDER BY created DESC LIMIT 1', (user_id, chat_id)).fetchone()
    if not row:
        raise HTTPException(404, 'No research job in this chat')
    return state(row)


@app.get('/jobs/{job_id}')
def read(job_id: str, user_id: str, chat_id: str):
    return state(owned(job_id, user_id, chat_id))


@app.get('/requests')
def request_state(user_id: str, chat_id: str, request_id: str):
    with database() as db:
        row = db.execute('SELECT * FROM job_requests WHERE user_id=? AND request_id=? AND chat_id=?', (user_id, request_id, chat_id)).fetchone()
    if not row:
        raise HTTPException(404, 'Research request not found')
    if not row['job_id']:
        return {'id': '', 'status': 'cancelled', 'stage': 'Cancelled', 'error': 'Research was cancelled.'}
    return state(owned(row['job_id'], user_id, chat_id))


@app.delete('/requests')
def cancel_request(user_id: str, chat_id: str, request_id: str, job_id: str | None = None):
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        request = db.execute('SELECT * FROM job_requests WHERE user_id=? AND request_id=?', (user_id, request_id)).fetchone()
        if request and request['chat_id'] != chat_id:
            raise HTTPException(404, 'Research request not found')
        if not request:
            target = db.execute('SELECT id FROM jobs WHERE id=? AND user_id=? AND chat_id=?', (job_id, user_id, chat_id)).fetchone() if job_id else None
            if job_id and not target:
                raise HTTPException(404, 'Research job not found')
            db.execute('INSERT INTO job_requests VALUES (?,?,?,?,NULL,?)', (user_id, chat_id, request_id, target['id'] if target else None, 0 if target else 1))
            request = db.execute('SELECT * FROM job_requests WHERE user_id=? AND request_id=?', (user_id, request_id)).fetchone()
        if not request['job_id']:
            return {'id': '', 'status': 'cancelled', 'stage': 'Cancelled', 'error': 'Research was cancelled.'}
        if job_id and request['job_id'] != job_id:
            raise HTTPException(409, 'Research request belongs to a different job')
        row = db.execute('SELECT * FROM jobs WHERE id=?', (request['job_id'],)).fetchone()
        changed = db.execute("UPDATE jobs SET status='cancelled',stage='Cancelled',pid=NULL WHERE id=? AND status='running'", (row['id'],)).rowcount
    if changed:
        stop_process(row)
    return state(owned(row['id'], user_id, chat_id))
