"""Bounded fake-CLI witnesses; no account/config/provider access."""
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
RUNNER = ROOT / 'scripts/run_claude.sh'

FAKE = r'''import json, os, subprocess, sys, time
from pathlib import Path
prompt = sys.stdin.read()
if os.environ['CAPTURE_CASE'] == 'transient_once':
    with Path(os.environ['STARTED']).with_name('inputs').open('a') as log:
        print(json.dumps(prompt), file=log)
if os.environ.get('SYSTEM_ARG_PATH'):
    Path(os.environ['SYSTEM_ARG_PATH']).write_bytes(sys.argv[sys.argv.index('--system-prompt')+1].encode())
mode = os.environ['CAPTURE_CASE']
Path(os.environ['STARTED']).write_text(str(os.getpid()))
def emit(obj):
    print(json.dumps(obj), flush=True)
blocks = set()
answer = ''
final_text = '{"verdict":"PASS","blocking_issues":[],"summary":"done"}'
def delta(text, thinking=False, uuid=None):
    global answer
    index = 1 if thinking else 0
    if not blocks:
        emit({'type':'stream_event','event':{'type':'message_start','message':{'id':'body'}}})
    if index not in blocks:
        emit({'type':'stream_event','event':{'type':'content_block_start','index':index,
              'content_block':{'type':'thinking' if thinking else 'text','text':''} }})
        blocks.add(index)
    if not thinking:
        answer += text
    obj = {'type':'stream_event', 'event':{'type':'content_block_delta', 'index':index,
         'delta':{'type':'thinking_delta','thinking':text} if thinking else {'type':'text_delta','text':text}}}
    if uuid is not None:
        obj['uuid'] = uuid
    emit(obj)
def result():
    if blocks:
        for index in sorted(blocks):
            emit({'type':'stream_event','event':{'type':'content_block_stop','index':index}})
        emit({'type':'stream_event','event':{'type':'message_stop'}})
    if answer != final_text and answer:
        emit({'type':'assistant','message':{'id':'final','content':[{'type':'text','text':final_text}]}})
    emit({'type':'result', 'subtype':'success', 'is_error':False, 'session_id':'fake-session',
          'result':final_text})
if mode == 'envelope':
    result()
    sys.exit(0)
if mode == 'buffered':
    time.sleep(.6)
    sys.stdout.write('legacy stdout\n')
    sys.stderr.write('legacy stderr\n')
    sys.exit(0)
if mode == 'transient':
    print('fetch failed: connection reset by peer', file=sys.stderr, flush=True)
    sys.exit(1)
if mode in ('hung', 'partial_child'):
    subprocess.Popen([sys.executable, '-c', 'import time; from pathlib import Path; time.sleep(1.3); Path('+repr(os.environ['MARKER'])+').write_text("orphan")'])
if mode == 'hung':
    time.sleep(30)
if mode == 'late_first':
    time.sleep(.7)
    result()
    sys.exit(0)
emit({'type':'system','subtype':'init','model':'named-one'})
if mode in ('malformed_type','progress_write_error'):
    # Both processes are short-lived even if supervision regresses.
    child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(4)'])
    with Path(os.environ['MARKER']).open('a') as log:
        log.write(f'{os.getpid()} {child.pid}\n')
    delta('evidence')
    if mode == 'malformed_type':
        emit({'type':[]})
    else:
        # Block the next atomic progress update without touching the raw log.
        run = next((Path(os.environ['STARTED']).parent/'answer.attempts').glob('run.*'))
        attempt = json.loads((run/'budget.json').read_text())['attempts_used']
        scratch = run/f'attempt_{attempt}.events.progress.tmp'
        for _ in range(50):
            try:
                scratch.mkdir()
                break
            except FileExistsError:
                time.sleep(.01)
        else:
            raise AssertionError('progress write fault was not installed')
    time.sleep(4)
elif mode == 'healthy':
    for i in range(6):
        delta(final_text[i*len(final_text)//6:(i+1)*len(final_text)//6])
        delta('PRIVATE_REASONING_'+str(i), thinking=True)
        time.sleep(.1)
    result()
elif mode == 'hard_progress':
    for i in range(100):
        delta('token'+str(i))
        time.sleep(.05)
    result()
elif mode == 'duplicates':
    for i in range(100):
        delta('same', uuid='duplicate-event')
        emit({'type':'system','subtype':'heartbeat'})
        time.sleep(.03)
elif mode in ('distinct_repeated_text','unidentified_repeated_text'):
    for i in range(6):
        delta('same', uuid='event-'+str(i) if mode=='distinct_repeated_text' else None)
        time.sleep(.1)
    result()
elif mode == 'same_id_replays':
    for i in range(100):
        delta('same', uuid='replayed-event')
        time.sleep(.03)
elif mode == 'quota_error':
    emit({'type':'error','error':{'type':'quota_exhausted', 'message':"You've reached your usage limit for this billing cycle"}})
    sys.exit(1)
elif mode == 'quota_body':
    delta('The error reference says: reached your usage limit for this billing cycle.')
    result()
elif mode == 'transient_once':
    state = Path(os.environ['MARKER'])
    if not state.exists():
        state.write_text('failed-once')
        emit({'type':'error','error':{'message':'connection reset by peer'}})
        sys.exit(1)
    delta('recovered')
    result()
elif mode == 'stall':
    delta('visible partial')
    time.sleep(30)
elif mode == 'degraded':
    delta('visible partial')
    print('unsupported transport line', flush=True)
    time.sleep(30)
elif mode == 'degraded_json':
    delta('visible partial')
    emit({'type':'unsupported_transport', 'payload':'opaque'})
    time.sleep(30)
elif mode == 'silent_stream':
    time.sleep(.6)
    result()
elif mode == 'incomplete':
    delta('{"verdict":"PASS","blocking_issues":[],"summary":"looks finished"}')
elif mode == 'terminal_then_hang':
    delta('partial')
    result()
    time.sleep(30)
elif mode == 'error_result':
    delta('partial')
    emit({'type':'result', 'subtype':'error_during_execution', 'is_error':True, 'result':'bad'})
elif mode == 'partial_child':
    delta('interrupted body')
    time.sleep(30)
'''


def setup(tmp_path, case, extra=()):
    bindir = tmp_path / 'bin'
    bindir.mkdir(exist_ok=True)
    cli = bindir / 'claude'
    cli.write_text('#!'+sys.executable+'\n'+FAKE)
    cli.chmod(0o755)
    prompt, system = tmp_path / 'prompt', tmp_path / 'system'
    prompt.write_text('Review the input.')
    system.write_text('Return a completed verdict.')
    out = tmp_path / 'answer'
    env = os.environ.copy()
    env.update(PATH=str(bindir)+os.pathsep+env.get('PATH',''), CAPTURE_CASE=case,
               STARTED=str(tmp_path/'started'), MARKER=str(tmp_path/'marker'),
               http_proxy='http://127.0.0.1:7890', https_proxy='http://127.0.0.1:7890',
               HTTP_PROXY='http://127.0.0.1:7890', HTTPS_PROXY='http://127.0.0.1:7890')
    cmd = ['bash',str(RUNNER),'--prompt-file',str(prompt),'--system-prompt-file',str(system),
           '--out',str(out),'--max-retries','1','--expected-secs','.1', *extra]
    return cmd, env, out


def receipt(out):
    directories = list(Path(str(out)+'.attempts').glob('run.*'))
    assert len(directories) == 1
    root = directories[0]
    return root, json.loads((root/'budget.json').read_text())


def progress(out):
    root, budget = receipt(out)
    return json.loads((root/budget['attempts'][-1]['progress']).read_text())


def run(tmp_path, case, extra=()):
    cmd, env, out = setup(tmp_path, case, extra)
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    return proc, out


def wait_started(tmp_path, proc):
    deadline = time.monotonic()+3
    while not (tmp_path/'started').exists() and proc.poll() is None and time.monotonic()<deadline:
        time.sleep(.02)
    assert (tmp_path/'started').exists(), 'fake CLI did not launch'


def test_healthy_generation_continues_beyond_soft_estimate(tmp_path):
    proc, out = run(tmp_path, 'healthy', ['--live-capture','--inactivity-secs','.2','--inactivity-grace-secs','.2'])
    assert proc.returncode == 0, proc.stderr
    assert json.loads(out.read_text())['verdict'] == 'PASS'
    state = progress(out)
    assert state['expected_duration_exceeded'] is True
    assert state['advancing_events'] == 12
    assert state['reported_model'] == 'named-one'
    root, budget = receipt(out)
    assert budget['hard_budget_secs'] is None
    assert list(root.glob('*.result.json'))
    assert 'PRIVATE_REASONING' not in json.dumps(state)+proc.stdout+proc.stderr
    assert 'PRIVATE_REASONING' not in Path(str(out)+'.partial').read_text()
    assert 'PRIVATE_REASONING' in (root/'attempt_1.events.jsonl').read_text()


def test_duplicate_events_and_heartbeats_do_not_advance(tmp_path):
    proc, out = run(tmp_path, 'duplicates', ['--live-capture','--inactivity-secs','.15','--inactivity-grace-secs','.15'])
    assert proc.returncode == 69, proc.stderr
    state = progress(out)
    assert state['event_count'] > 5
    assert state['advancing_events'] == 1
    assert state['answer_chars'] == 4
    assert state['termination_reason'] == 'confirmed_inactivity'
    assert Path(str(out)+'.partial').read_text() == 'same'
    assert not out.exists()


@pytest.mark.parametrize('case', ['distinct_repeated_text','unidentified_repeated_text'])
def test_distinct_event_ids_advance_even_when_text_repeats(tmp_path, case):
    proc, out = run(tmp_path, case, ['--live-capture','--inactivity-secs','.15','--inactivity-grace-secs','.15'])
    assert proc.returncode == 0, proc.stderr
    assert progress(out)['advancing_events'] == 6
    assert progress(out)['answer_chars'] == 24


def test_same_event_id_replays_do_not_reset_inactivity(tmp_path):
    proc, out = run(tmp_path, 'same_id_replays', ['--live-capture','--inactivity-secs','.15','--inactivity-grace-secs','.15'])
    assert proc.returncode == 69, proc.stderr
    assert progress(out)['advancing_events'] == 1
    assert not out.exists()


def test_typed_stdout_quota_error_stops_after_one_attempt(tmp_path):
    proc, out = run(tmp_path, 'quota_error', ['--live-capture','--max-retries','3','--sleep-secs','0'])
    assert proc.returncode == 1, proc.stderr
    assert 'deterministic' in proc.stderr
    assert receipt(out)[1]['attempts_used'] == 1
    assert not out.exists()


def test_quota_words_in_answer_are_not_a_typed_error(tmp_path):
    proc, out = run(tmp_path, 'quota_body', ['--live-capture'])
    assert proc.returncode == 0, proc.stderr
    assert receipt(out)[1]['attempts_used'] == 1
    assert all(p.read_text() == '' for p in receipt(out)[0].glob('*.error.log'))


def test_typed_transient_error_can_retry_to_completion(tmp_path):
    proc, out = run(tmp_path, 'transient_once', ['--live-capture','--max-retries','2','--sleep-secs','0'])
    assert proc.returncode == 0, proc.stderr
    assert receipt(out)[1]['attempts_used'] == 2
    assert out.exists()


def test_cancel_during_backoff_is_immediate_and_starts_no_retry(tmp_path):
    cmd, env, out = setup(tmp_path, 'transient', ['--max-retries','2','--sleep-secs','20'])
    proc = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
    try:
        wait_started(tmp_path, proc)
        deadline = time.monotonic()+3
        while receipt(out)[1]['attempts'][-1]['status'] == 'running' and time.monotonic()<deadline:
            time.sleep(.02)
        time.sleep(.15)
        assert proc.poll() is None
        start = time.monotonic()
        proc.send_signal(signal.SIGTERM)
        stdout, stderr = proc.communicate(timeout=3)
        assert time.monotonic()-start < 3
        assert proc.returncode == 143, stdout+stderr
        assert receipt(out)[1]['status'] == 'cancelled'
        assert receipt(out)[1]['attempts_used'] == 1
        assert not out.exists()
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.communicate(timeout=3)


def test_observable_stall_needs_diagnostic_and_grace(tmp_path):
    proc, out = run(tmp_path, 'stall', ['--live-capture','--inactivity-secs','.15','--inactivity-grace-secs','.2'])
    assert proc.returncode == 69
    state = progress(out)
    assert state['elapsed_secs'] >= .35
    assert state['capture_health'] == 'observable'
    assert state['inactivity_diagnostics'][0]['process_status'] == 'running'
    assert state['inactivity_diagnostics'][0]['provider_status'] == 'unknown'
    assert not out.exists()


def test_silent_reasoning_stream_has_unknown_progress_and_is_not_stalled(tmp_path):
    proc, out = run(tmp_path, 'silent_stream', ['--live-capture','--inactivity-secs','.1','--inactivity-grace-secs','.1'])
    assert proc.returncode == 0
    assert progress(out)['capture_health'] == 'unknown'
    assert progress(out)['termination_reason'] is None


def test_buffered_unknown_transport_preserves_default_output_bytes(tmp_path):
    proc, out = run(tmp_path, 'buffered', ['--inactivity-secs','.1','--inactivity-grace-secs','.1'])
    assert proc.returncode == 0
    assert out.read_text() == 'legacy stdout\nlegacy stderr\n'
    assert progress(out)['capture_health'] == 'unknown'
    assert progress(out)['termination_reason'] is None


@pytest.mark.parametrize('case', ['late_first', 'hard_progress'])
def test_total_budget_includes_real_cli_startup(tmp_path, case):
    proc, out = run(tmp_path, case, ['--live-capture','--timeout-secs','.6'])
    assert proc.returncode == 124, proc.stderr
    root, budget = receipt(out)
    assert budget['deadline_monotonic'] - budget['started_monotonic'] == pytest.approx(.6)
    assert budget['elapsed_secs'] >= .6
    assert budget['status'] == 'failed'
    assert not out.exists()
    if budget['attempts']:
        attempt = budget['attempts'][0]
        assert attempt['termination_reason'] == 'hard_budget_exhausted'
        if attempt.get('launched') is False:
            assert not (tmp_path/'started').exists()
            return
        assert progress(out)['termination_reason'] == 'hard_budget_exhausted'
        # A cold interpreter can consume the entire budget before any event.
        # Retain every actual delta, without assuming when the first one ran.
        raw = (root/'attempt_1.events.jsonl').read_text()
        if case == 'late_first':
            assert not progress(out)['advancing_events']
        deltas = [json.loads(line).get('event', {}).get('delta', {}).get('text', '')
                  for line in raw.splitlines() if line.strip()]
        assert Path(str(out)+'.partial').read_text() == ''.join(deltas)


def supervise(tmp_path, monkeypatch, case, *, before_run=.1, exit_at=None, limit=.6,
              cleanup_delay=0., reserve_delay=0., capture=True):
    """Drive the real budget and capture loop with a deterministic child clock."""
    monkeypatch.syspath_prepend(str(ROOT/'scripts'))
    spec = importlib.util.spec_from_file_location('claude_budget', ROOT/'scripts/process_budget.py')
    budget = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(budget)
    now = 0.
    budget.time = SimpleNamespace(monotonic=lambda: now, get_clock_info=time.get_clock_info)
    budget.signal = SimpleNamespace(**vars(signal))
    budget.signal.signal = lambda *_: None
    out = tmp_path/'answer'
    root = Path(str(out)+'.attempts')/'run.simulated'
    root.mkdir(parents=True)
    state = root/'budget.json'
    raw = root/'attempt_1.events.jsonl'

    save = budget.save

    def delayed_save(path, value):
        nonlocal now
        if case == 'final_write_error' and path != state and value.get('exit_code') == 0:
            raise OSError('final progress update failed')
        save(path, value)
        if path == state and value['attempts'] and value['attempts'][-1]['status'] == 'running':
            now += reserve_delay

    budget.save = delayed_save

    def invoke(action, *args):
        monkeypatch.setattr(sys, 'argv', ['process_budget.py', action, '--state', str(state),
                            '--out', str(out), '--timeout-secs', str(limit),
                            *(['--capture'] if capture else []),
                            '--inactivity-secs', '.1', '--inactivity-grace-secs', '.1', *args])
        return budget.main()

    def emit(obj):
        with raw.open('a') as stream:
            stream.write(json.dumps(obj)+'\n')

    def event(kind, **fields):
        emit({'type':'stream_event', 'event':{'type':kind, **fields}})

    def delta():
        event('content_block_delta', index=0, delta={'type':'text_delta', 'text':'token'})

    child = SimpleNamespace(pid=42, returncode=0)
    cleanup = []

    def spawn(*args, **kwargs):
        assert now < limit
        if not capture:
            raw.write_text('done')
        elif case in ('terminal','final_write_error'):
            emit({'type':'result','subtype':'success','is_error':False,'result':'done'})
        else:
            event('message_start', message={'id':'one'})
            event('content_block_start', index=0, content_block={'type':'text'})
            delta()
            if case == 'degraded':
                with raw.open('a') as stream:
                    stream.write('unsupported transport line\n')
            if case == 'degraded_json':
                emit({'type':'unsupported_transport'})
        return child

    def poll(pid, wait):
        nonlocal now
        assert pid == child.pid and now < 1, 'child was not stopped'
        if wait:
            now = round(now + wait, 6)
            if case == 'hard_progress':
                delta()
        return exit_at is not None and now >= exit_at

    def stop(proc, reaped):
        nonlocal now
        cleanup.append((proc, reaped, now))
        now += cleanup_delay

    budget.subprocess = SimpleNamespace(Popen=spawn, DEVNULL=subprocess.DEVNULL)
    budget.child_exited = poll
    budget.stop_group = stop
    assert invoke('init') == 0
    now = before_run
    code = invoke('run', '--stdout', str(raw), '--stderr', str(root/'err'), '--', 'fake-cli')
    assert invoke('finish', '--exit-code', str(code)) == 0
    assert cleanup == ([] if before_run + reserve_delay >= limit else [(child, False, min(exit_at or limit, limit))])
    return code, out


def test_exhausted_before_launch_does_not_create_attempt(tmp_path, monkeypatch):
    code, out = supervise(tmp_path, monkeypatch, 'hard_progress', before_run=.7)
    assert code == 124
    assert receipt(out)[1]['attempts'] == []
    assert not out.exists()


def test_slow_attempt_reservation_cannot_launch_after_deadline(tmp_path, monkeypatch):
    code, out = supervise(tmp_path, monkeypatch, 'hard_progress', reserve_delay=.6)
    assert code == 124
    attempt, = receipt(out)[1]['attempts']
    assert attempt['launched'] is False
    assert attempt['status'] == 'timed_out'
    assert attempt['termination_reason'] == 'hard_budget_exhausted'
    assert not out.exists()


def test_explicit_hard_budget_stops_advancing_generation(tmp_path, monkeypatch):
    code, out = supervise(tmp_path, monkeypatch, 'hard_progress', before_run=.12)
    assert code == 124
    state = progress(out)
    assert state['advancing_events'] >= 4
    assert state['termination_reason'] == 'hard_budget_exhausted'
    assert Path(str(out)+'.partial').read_text() == 'token' * state['advancing_events']
    assert not out.exists()


@pytest.mark.parametrize('case', ['degraded','degraded_json'])
def test_degraded_capture_cannot_trigger_inactivity_kill(tmp_path, monkeypatch, case):
    code, out = supervise(tmp_path, monkeypatch, case)
    assert code == 124
    state = progress(out)
    assert state['capture_health'] == 'degraded'
    assert state['inactivity_diagnostics']
    assert state['termination_reason'] == 'hard_budget_exhausted'
    assert Path(str(out)+'.partial').read_text() == 'token'
    assert not out.exists()


@pytest.mark.parametrize('case', ['hung','partial_child'])
def test_default_no_hard_cap_user_cancel_cleans_group_and_retains_evidence(tmp_path, case):
    extra = ['--inactivity-secs','.1','--inactivity-grace-secs','.1'] if case == 'hung' else ['--live-capture']
    cmd, env, out = setup(tmp_path, case, extra)
    proc = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
    try:
        wait_started(tmp_path, proc)
        time.sleep(.4)
        assert proc.poll() is None
        root, budget = receipt(out)
        assert budget['deadline_monotonic'] is None
        assert (root/'attempt_1.events.jsonl').exists()
        if case == 'partial_child':
            assert Path(str(out)+'.partial').read_text() == 'interrupted body'
        proc.send_signal(signal.SIGTERM)
        stdout, stderr = proc.communicate(timeout=3)
        assert proc.returncode == 143, stdout+stderr
        assert not out.exists()
        assert receipt(out)[1]['status'] == 'cancelled'
        time.sleep(1.0)
        assert not (tmp_path/'marker').exists(), 'descendant survived cancellation'
        if case == 'partial_child':
            assert Path(str(out)+'.partial').read_text() == 'interrupted body'
            assert (root/'attempt_1.events.jsonl').stat().st_size > 0
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.communicate(timeout=3)


@pytest.mark.parametrize('case', ['incomplete','error_result'])
def test_partial_or_error_result_is_never_completed(tmp_path, case):
    proc, out = run(tmp_path, case, ['--live-capture'])
    assert proc.returncode == 65
    assert not out.exists()
    assert Path(str(out)+'.partial').read_text()
    assert receipt(out)[1]['status'] == 'failed'


@pytest.mark.parametrize('exit_at, expected', [(None, 124), (.55, 0), (.6, 124)])
def test_terminal_event_requires_successful_exit_before_deadline(tmp_path, monkeypatch, exit_at, expected):
    # The result arrives immediately. A process that hangs or exits right
    # at the deadline cannot turn that event into a completed delivery.
    code, out = supervise(tmp_path, monkeypatch, 'terminal', exit_at=exit_at, limit=.5 if exit_at is None else .6)
    assert code == expected
    assert progress(out)['complete_result_seen'] is True
    if expected:
        assert not out.exists()
    else:
        assert out.read_text() == 'done'


@pytest.mark.parametrize('capture', [True, False])
def test_late_exit_never_delivers_after_group_cleanup(tmp_path, monkeypatch, capture):
    code, out = supervise(tmp_path, monkeypatch, 'terminal', exit_at=.55, cleanup_delay=.1, capture=capture)
    assert code == 124
    assert progress(out)['termination_reason'] == 'hard_budget_exhausted'
    assert not out.exists()


def test_live_capture_does_not_mirror_private_events_into_ambient_legacy_logs(tmp_path):
    cmd, env, out = setup(tmp_path, 'healthy', ['--live-capture'])
    ambient = tmp_path / 'peer-visible-log'
    env['RESEARCH_TEAM_ATTEMPT_LOG_DIR'] = str(ambient)
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert proc.returncode == 0
    assert list(ambient.glob('*')) == []
    root, _ = receipt(out)
    assert 'PRIVATE_REASONING' in (root/'attempt_1.events.jsonl').read_text()

@pytest.mark.parametrize('ending',['\n','\r\n','\n\n'])
def test_actual_system_prompt_argv_preserves_original_terminal_newlines(tmp_path,ending):
    cmd,env,out=setup(tmp_path,'silent_stream',['--live-capture'])
    original=('Neutral original system λ'+ending).encode()
    (tmp_path/'system').write_bytes(original)
    captured=tmp_path/'actual-system-argv';env['SYSTEM_ARG_PATH']=str(captured)
    proc=subprocess.run(cmd,env=env,capture_output=True,text=True,timeout=8)
    assert proc.returncode==0,proc.stderr
    assert captured.read_bytes()==original


@pytest.mark.parametrize('case', ['malformed_type','progress_write_error'])
def test_supervision_fault_stops_group_and_never_retries(tmp_path, case):
    proc, out = run(tmp_path, case, ['--live-capture','--max-retries','2','--sleep-secs','0'])
    calls = (tmp_path/'marker').read_text().splitlines()
    pids = [int(pid) for call in calls for pid in call.split()]
    # The supervisor reaps its own child. Allow a short interval for the OS
    # to reap a descendant that exited when the group received its signal.
    deadline = time.monotonic() + 1
    while pids and time.monotonic() < deadline:
        for pid in pids.copy():
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                pids.remove(pid)
        if pids:
            time.sleep(.02)
    assert not pids, (pids, calls, proc.stderr)
    assert len(calls) == 1
    assert proc.returncode == 70
    assert 'Traceback' not in proc.stderr
    assert not out.exists()
    root, state = receipt(out)
    assert state['status'] == 'failed'
    attempt, = state['attempts']
    assert attempt['status'] != 'running'
    assert attempt['exit_code'] == proc.returncode
    assert attempt['termination_reason'] == 'supervision_error'
    assert b'evidence' in (root/attempt['stdout']).read_bytes()


@pytest.mark.parametrize('flag', ['--prompt-file', '--system-prompt-file'])
@pytest.mark.parametrize('suffix', ['.not-hermetic', '.not-hermetic.partial'])
def test_rejected_output_paths_cannot_remove_inputs(tmp_path, flag, suffix):
    cmd, env, out = setup(tmp_path, 'quota_body', ['--live-capture'])
    target = Path(str(out)+suffix)
    target.write_bytes(b'preserve original input\r\n')
    cmd[cmd.index(flag)+1] = str(target)
    out.write_bytes(b'earlier result')
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert target.exists() and target.read_bytes() == b'preserve original input\r\n', proc.stderr
    assert out.read_bytes() == b'earlier result'
    assert proc.returncode == 2
    assert not (tmp_path/'started').exists()


@pytest.mark.parametrize('alias', ['symlink','hardlink','session'])
def test_auxiliary_output_alias_cannot_mutate_prompt(tmp_path, alias):
    cmd, env, out = setup(tmp_path, 'quota_body', ['--live-capture'])
    prompt = tmp_path/'prompt'
    sidecar = Path(str(out)+'.not-hermetic')
    if alias == 'symlink':
        sidecar.symlink_to(prompt)
    elif alias == 'hardlink':
        os.link(prompt, sidecar)
    else:
        cmd += ['--session-id-file',str(prompt)]
    original = prompt.read_bytes()
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert prompt.read_bytes() == original
    assert proc.returncode == 2
    assert not (tmp_path/'started').exists()
    if alias != 'session':
        assert sidecar.samefile(prompt)


def test_failed_final_progress_write_cannot_publish_output(tmp_path, monkeypatch):
    code, out = supervise(tmp_path, monkeypatch, 'final_write_error', exit_at=.55)
    assert code != 0
    assert not out.exists()
    assert receipt(out)[1]['status'] == 'failed'


def test_distinct_inputs_and_session_file_clear_stale_rejections(tmp_path):
    session = tmp_path/'session-id'
    cmd, env, out = setup(tmp_path, 'quota_body', ['--live-capture','--session-id-file',str(session)])
    rejected = [Path(str(out)+suffix) for suffix in ('.not-hermetic','.not-hermetic.partial')]
    for sidecar in rejected:
        sidecar.write_bytes(b'stale')
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert proc.returncode == 0, proc.stderr
    assert session.read_text() == 'fake-session\n'
    assert out.read_text()
    assert not any(item.exists() for item in rejected)


@pytest.mark.parametrize('mode', ['envelope', 'quota_body'])
@pytest.mark.parametrize('alias', ['out', 'partial', 'not-hermetic', 'not-hermetic.partial', 'symlink', 'hardlink'])
def test_session_file_must_be_distinct_from_result_paths(tmp_path, mode, alias):
    cmd, env, out = setup(tmp_path, mode, ['--live-capture'] if mode == 'quota_body' else [])
    out.write_bytes(b'previous delivery')
    session = tmp_path/'session'
    if alias == 'symlink':
        session.symlink_to(out)
    elif alias == 'hardlink':
        os.link(out, session)
    else:
        session = out if alias == 'out' else Path(str(out)+'.'+alias)
    cmd += ['--session-id-file', str(session)]
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert proc.returncode == 2, proc.stderr
    assert not (tmp_path/'started').exists()
    assert out.read_bytes() == b'previous delivery'
    assert (tmp_path/'prompt').read_text() == 'Review the input.'
    if alias in ('symlink', 'hardlink'):
        assert session.samefile(out)


def test_distinct_buffered_session_receives_identifier_and_answer(tmp_path):
    session = tmp_path/'session'
    proc, out = run(tmp_path, 'envelope', ['--session-id-file', str(session)])
    assert proc.returncode == 0, proc.stderr
    assert json.loads(out.read_text())['verdict'] == 'PASS'
    assert session.read_bytes() == b'fake-session\n'


@pytest.mark.parametrize('utility, failure', [('cat', 74), ('mv', 73)])
def test_failed_buffered_delivery_never_promotes_a_fragment(tmp_path, utility, failure):
    cmd, env, out = setup(tmp_path, 'buffered', ['--max-retries','2','--sleep-secs','0'])
    faulty = tmp_path/'bin'/utility
    faulty.write_text(f'#!/bin/sh\nprintf truncated\nexit {failure}\n')
    faulty.chmod(0o755)
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert proc.returncode == failure, (proc.stderr, out.read_bytes() if out.exists() else None)
    assert not out.exists()
    root, state = receipt(out)
    assert state['status'] == 'failed' and state['runner_exit_code'] == failure
    assert state['attempts_used'] == 1
    assert (root/'attempt_1.events.jsonl').read_bytes() == b'legacy stdout\n'
    assert (root/'attempt_1.stderr.log').read_bytes() == b'legacy stderr\n'
    assert (tmp_path/'prompt').read_text() == 'Review the input.'


@pytest.mark.parametrize('suffix', ['stdout.log', 'stderr.log', 'meta.json'])
def test_buffered_attempt_log_cannot_replace_retry_input(tmp_path, suffix):
    cmd, env, out = setup(tmp_path, 'transient_once', ['--max-retries','2','--sleep-secs','0'])
    target = tmp_path/f'attempt_01.{suffix}'
    target.write_bytes(b'original prompt')
    cmd[cmd.index('--prompt-file')+1] = str(target)
    env.update(RESEARCH_TEAM_ATTEMPT_LOG_DIR=str(tmp_path), RESEARCH_TEAM_ATTEMPT_LOG_PREFIX='')
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert target.read_bytes() == b'original prompt'
    assert proc.returncode == 2, proc.stderr
    assert not (tmp_path/'started').exists()
    assert not out.exists()


def test_buffered_attempt_log_checks_prefixed_later_alias(tmp_path):
    cmd, env, out = setup(tmp_path, 'transient_once', ['--max-retries','2','--sleep-secs','0'])
    env.update(RESEARCH_TEAM_ATTEMPT_LOG_DIR=str(tmp_path), RESEARCH_TEAM_ATTEMPT_LOG_PREFIX='seat_')
    os.link(tmp_path/'system', tmp_path/'seat_attempt_02.stdout.log')
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert (tmp_path/'system').read_text() == 'Return a completed verdict.'
    assert proc.returncode == 2, proc.stderr
    assert not (tmp_path/'started').exists()
    assert not out.exists()


def test_distinct_buffered_attempt_logs_keep_each_input(tmp_path):
    cmd, env, out = setup(tmp_path, 'transient_once', ['--max-retries','2','--sleep-secs','0'])
    env.update(RESEARCH_TEAM_ATTEMPT_LOG_DIR=str(tmp_path), RESEARCH_TEAM_ATTEMPT_LOG_PREFIX='seat_')
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=8)
    assert proc.returncode == 0, proc.stderr
    assert [json.loads(line) for line in (tmp_path/'inputs').read_text().splitlines()] == ['Review the input.'] * 2
    assert (tmp_path/'seat_attempt_02.stdout.log').read_bytes() == out.read_bytes()
    assert json.loads((tmp_path/'seat_attempt_01.meta.json').read_text())['exit_code'] == 1
