"""Adversarial workflow adapter checks using only synthetic exact-byte inputs."""
import hashlib
import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
GATE = ROOT / 'skills/research-team/scripts/gates/check_workflow_literature.py'
sys.path.insert(0, str(Path(__file__).parent))
from test_literature_trace_gate import _write_project, _write_trace, _write_saturation, _saturated_doc
from test_knowledge_layers_gate import _reading_ready_note


def fixture(root: Path, *, disable_trace: bool = True) -> dict:
    root = root.resolve()
    _write_project(root, stage='exploration')
    _write_trace(root)
    # Disabled project flags must not bypass an explicitly required workflow check.
    if disable_trace:
        (root / 'research_team_config.json').write_text(json.dumps({'features': {'literature_trace_gate': False}}))
    data = _saturated_doc()
    data['workflow_binding'] = {'workflow_id': 'literature_gap_analysis', 'plan_sha256': 'a' * 64,
                                'outputs_sha256': 'b' * 64}
    source = root / 'sources/original.tex'
    source.parent.mkdir()
    source.write_text('\\section{Method}\nA full-text source fixture.\n')
    note = root / 'knowledge_base/literature/core.md'
    note.parent.mkdir()
    note.write_text('Paper ID: provider:catalog:core-1\n' + _reading_ready_note().replace('full_text_pdf', 'latex_source'))
    data['source_first_reading']['notes'] = [{'paper_id': 'provider:catalog:core-1',
        'note_path': note.relative_to(root).as_posix(), 'source_path': source.relative_to(root).as_posix(),
        'source_sha256': hashlib.sha256(source.read_bytes()).hexdigest()}]
    _write_saturation(root, data)
    for name in data['citation_graph']['seeds'][0]['artifacts'].values():
        (root / name).write_text('[]\n')
    pool = root / data['candidate_pool']['artifact']
    pool.parent.mkdir(parents=True, exist_ok=True)
    pool.write_text(json.dumps(data['candidate_pool']['candidates']) + '\n')
    return data


def run(root: Path) -> tuple[subprocess.CompletedProcess, dict]:
    request = {'schema_version': 1, 'project_root': str(root.resolve()), 'run_id': 'RUN-1',
        'workflow_id': 'literature_gap_analysis', 'plan_sha256': 'a' * 64, 'outputs_sha256': 'b' * 64,
        'check_id': 'literature_evidence_coverage', 'requirements': {
            'saturation_path': 'knowledge_base/methodology_traces/literature_saturation.json',
            'trace_path': 'knowledge_base/methodology_traces/literature_queries.md',
            'providers_expected': ['inspire', 'arxiv', 'openalex', 'web'],
            'workflow_binding_required': True, 'source_first_reading_required': True}}
    req = root / 'request.json'
    output = root / 'result.json'
    req.write_text(json.dumps(request))
    proc = subprocess.run([sys.executable, str(GATE), '--request', str(req), '--output', str(output)],
                          capture_output=True, text=True)
    return proc, json.loads(output.read_text())


def save(root: Path, data: dict) -> None:
    (root / 'knowledge_base/methodology_traces/literature_saturation.json').write_text(json.dumps(data))


def test_complete_coverage_binds_all_nested_reads_and_ignores_skip_flags(tmp_path: Path):
    fixture(tmp_path)
    proc, result = run(tmp_path)
    assert proc.returncode == 0, result
    assert result['status'] == 'passed'
    assert 'semantic/scientific review remains separate' in result['summary']
    inputs = {item['path']: item['sha256'] for item in result['inputs']}
    expected = {'knowledge_base/methodology_traces/literature_saturation.json',
        'knowledge_base/methodology_traces/literature_queries.md', 'artifacts/literature/candidates.jsonl',
        'artifacts/identity/candidate-0.json', 'artifacts/identity/candidate-1.json',
        'artifacts/literature/catalog-core-1-bibliography.json', 'knowledge_base/literature/core.md',
        'artifacts/literature/catalog-core-1-references.json', 'artifacts/literature/catalog-core-1-citations.json',
        'sources/original.tex'}
    assert set(inputs) == expected
    assert all(hashlib.sha256((tmp_path / path).read_bytes()).hexdigest() == digest for path, digest in inputs.items())
    assert result['plan_sha256'] == 'a' * 64 and result['outputs_sha256'] == 'b' * 64


@pytest.mark.parametrize('change', ['binding', 'source_pin', 'abstract_only', 'unavailable', 'other', 'provider', 'coverage', 'core', 'empty_pool', 'legacy_notes'])
def test_refuses_incomplete_or_contradictory_evidence(tmp_path: Path, change: str):
    data = fixture(tmp_path)
    if change == 'binding': data['workflow_binding']['outputs_sha256'] = 'c' * 64
    elif change == 'source_pin': data['source_first_reading']['notes'][0]['source_sha256'] = 'c' * 64
    elif change in {'abstract_only', 'unavailable', 'other'}:
        note = tmp_path / 'knowledge_base/literature/core.md'
        note.write_text(note.read_text().replace('latex_source', change))
    elif change == 'provider': del data['providers']['web']
    elif change == 'coverage': data['final_status'] = 'coverage_incomplete'
    elif change == 'core': data['source_first_reading']['notes'] = []
    elif change == 'empty_pool': (tmp_path / data['candidate_pool']['artifact']).write_bytes(b'')
    elif change == 'legacy_notes': data['source_first_reading']['notes'] = ['knowledge_base/literature/core.md']
    save(tmp_path, data)
    proc, result = run(tmp_path)
    assert proc.returncode == 1, result
    assert result['status'] in {'failed', 'incomplete'}


@pytest.mark.parametrize('target', ['sources/original.tex', 'artifacts/identity/candidate-0.json',
    'artifacts/literature/catalog-core-1-bibliography.json'])
def test_missing_nested_inputs_are_incomplete(tmp_path: Path, target: str):
    fixture(tmp_path)
    (tmp_path / target).unlink()
    proc, result = run(tmp_path)
    assert proc.returncode == 1
    assert result['status'] == 'incomplete', result


@pytest.mark.parametrize('target', ['sources/original.tex', 'artifacts/identity/candidate-0.json'])
def test_symlink_aliases_cannot_satisfy_byte_binding(tmp_path: Path, target: str):
    fixture(tmp_path)
    path = tmp_path / target
    actual = path.with_name('actual-' + path.name)
    path.rename(actual)
    path.symlink_to(actual.name)
    proc, result = run(tmp_path)
    assert proc.returncode == 1 and result['status'] == 'failed', result


def test_observed_reads_reject_replacement_and_reset_context(tmp_path: Path):
    sys.path.insert(0, str(ROOT / 'skills/research-team/scripts/lib'))
    from workflow_literature_reads import ObservedProjectReads, EvidenceInvalid
    from literature_artifact_refs import observed_project_reads, resolve_pinned_project_json
    path = tmp_path / 'data.json'
    path.write_text('{}')
    tracker = ObservedProjectReads(tmp_path.resolve())
    tracker.read(path)
    replacement = tmp_path / 'replacement.json'
    replacement.write_text('{}')
    replacement.replace(path)
    with pytest.raises(EvidenceInvalid): tracker.finish()
    ref = f'project://data.json#sha256:{hashlib.sha256(path.read_bytes()).hexdigest()}'
    with pytest.raises(RuntimeError):
        with observed_project_reads(lambda _: (_ for _ in ()).throw(RuntimeError('observer'))):
            resolve_pinned_project_json(ref, tmp_path, 'record', [])
    errors = []
    assert resolve_pinned_project_json(ref, tmp_path, 'record', errors)[0] == {}
    assert errors == []


def test_missing_source_form_is_failed_not_a_runtime_outage(tmp_path: Path):
    fixture(tmp_path)
    note = tmp_path / 'knowledge_base/literature/core.md'
    note.write_text(note.read_text().replace('- Source form actually read: latex_source\n', ''))
    proc, result = run(tmp_path)
    assert proc.returncode == 1 and result['status'] == 'failed', result


def test_missing_citation_runtime_is_unavailable_even_with_evidence(tmp_path: Path, monkeypatch):
    fixture(tmp_path)
    run(tmp_path)
    monkeypatch.syspath_prepend(str(GATE.parent))
    monkeypatch.syspath_prepend(str(GATE.parent.parent / 'lib'))
    import check_workflow_literature
    import literature_identity_provenance
    monkeypatch.setattr(literature_identity_provenance, '_load_citation_contract', lambda: None)
    request = json.loads((tmp_path / 'request.json').read_text())
    result = check_workflow_literature.evaluate(request)
    assert result['status'] == 'unavailable'
    assert 'dependency is unavailable' in result['findings'][0]


@pytest.mark.parametrize('paper_id', ['', 'provider:catalog:unrelated', 'not-a-stable-locator'])
def test_note_identity_is_intrinsic_not_entry_label(tmp_path: Path, paper_id: str):
    fixture(tmp_path)
    note = tmp_path / 'knowledge_base/literature/core.md'
    text = note.read_text()
    text = text.replace('Paper ID: provider:catalog:core-1\n', f'Paper ID: {paper_id}\n' if paper_id else '')
    note.write_text(text)
    proc, result = run(tmp_path)
    assert proc.returncode == 1 and result['status'] == 'failed', result
    assert any('Paper ID' in item for item in result['findings'])


def test_note_identity_accepts_provenance_validated_alias(tmp_path: Path):
    fixture(tmp_path)
    note = tmp_path / 'knowledge_base/literature/core.md'
    note.write_text(note.read_text().replace('Paper ID: provider:catalog:core-1', 'Paper ID: provider:registry:record-1'))
    proc, result = run(tmp_path)
    assert proc.returncode == 0 and result['status'] == 'passed', result


def test_one_note_path_cannot_be_relabelled_for_another_paper(tmp_path: Path):
    data = fixture(tmp_path)
    second = dict(data['source_first_reading']['notes'][0], paper_id='doi:10.1000/example')
    data['source_first_reading']['notes'].append(second)
    save(tmp_path, data)
    proc, result = run(tmp_path)
    assert proc.returncode == 1 and result['status'] == 'failed', result
    assert any('one note_path' in item for item in result['findings'])


@pytest.mark.parametrize('change', ['unrelated', 'missing', 'extra', 'duplicate', 'malformed', 'mismatched_field', 'object_wrapper'])
def test_candidate_archive_must_equal_inline_ledger(tmp_path: Path, change: str):
    data = fixture(tmp_path)
    pool = tmp_path / data['candidate_pool']['artifact']
    records = json.loads(pool.read_text())
    if change == 'unrelated': records = [{'id': 'provider:catalog:unrelated'}]
    elif change == 'missing': records.pop()
    elif change == 'extra': records.append({'id': 'provider:catalog:extra'})
    elif change == 'duplicate': records.append(records[0])
    elif change == 'mismatched_field': records[0]['rationale'] = 'unrelated disposition rationale'
    elif change == 'object_wrapper': records = {'candidates': records}
    pool.write_text('arbitrary nonempty data' if change == 'malformed' else json.dumps(records))
    proc, result = run(tmp_path)
    assert proc.returncode == 1 and result['status'] == 'failed', result


def test_candidate_archive_accepts_jsonl_and_semantic_object_order(tmp_path: Path):
    data = fixture(tmp_path)
    pool = tmp_path / data['candidate_pool']['artifact']
    records = json.loads(pool.read_text())
    pool.write_text('\n'.join(json.dumps(dict(reversed(list(item.items())))) for item in reversed(records)) + '\n')
    proc, result = run(tmp_path)
    assert proc.returncode == 0 and result['status'] == 'passed', result


@pytest.mark.parametrize('payload', ['[{"id":"one","id":"two"}]', '[{"id":"one","value":NaN}]'])
def test_candidate_archive_rejects_ambiguous_or_non_json_values(tmp_path: Path, payload: str):
    data = fixture(tmp_path)
    (tmp_path / data['candidate_pool']['artifact']).write_text(payload)
    proc, result = run(tmp_path)
    assert proc.returncode == 1 and result['status'] == 'failed', result


@pytest.mark.parametrize('level,location', [
    ('cited', 'bibliography_candidate_screening[0]'),
    ('own', 'paper_method_descriptions[0]'),
    ('screen', 'bibliography_candidate_screening[0]'),
    ('audit', 'method_family_audit.status'),
    ('no_family', 'requires at least one taxonomy family'),
    ('excluded', None),
])
def test_method_evidence_in_both_readers(tmp_path: Path, level, location):
    from test_literature_trace_gate import _run_gate

    data = fixture(tmp_path, disable_trace=False)
    audit = data['method_family_audit']
    source = audit['source_audits'][0]
    item = source['bibliography_candidate_screening'][0]
    if level == 'audit':
        audit['status'] = 'coverage_debt'
    elif level == 'own':
        source['paper_method_descriptions'][0].update(disposition='coverage_debt', family_ids=[])
    elif level == 'screen':
        for key in ('description', 'method_features', 'family_ids', 'method_disposition'):
            del item[key]
        item['disposition'] = 'coverage_debt'
    elif level == 'no_family':
        item['family_ids'] = []
    elif level == 'excluded':
        item.update(method_disposition='out_of_scope', family_ids=[],
                    rationale='The cited construction addresses a different observable.')
    else:
        item.update(method_disposition='coverage_debt', family_ids=[])
    save(tmp_path, data)
    direct = _run_gate(tmp_path)
    proc, result = run(tmp_path)
    expected = 1 if location else 0
    assert (direct.returncode, proc.returncode) == (expected, expected), (direct.stdout, result)
    assert result['status'] == ('failed' if location else 'passed')
    if location:
        assert location in direct.stdout and location in json.dumps(result)


def test_unresolved_cited_method_can_be_reported_as_incomplete_during_exploration(tmp_path: Path):
    from test_literature_trace_gate import _run_gate

    _write_project(tmp_path, stage='exploration')
    _write_trace(tmp_path)
    data = _saturated_doc(final_status='coverage_incomplete')
    data['method_family_audit']['source_audits'][0]['bibliography_candidate_screening'][0].update(
        method_disposition='coverage_debt', family_ids=[])
    _write_saturation(tmp_path, data)
    direct = _run_gate(tmp_path)
    assert direct.returncode == 0 and 'final_status: coverage_incomplete' in direct.stdout


@pytest.mark.parametrize('substitute', ['candidate_pool', 'query_log', 'note_copy', 'pdf_label'])
def test_bound_metadata_or_a_note_cannot_become_original_text(tmp_path: Path, substitute: str):
    data = fixture(tmp_path)
    item = data['source_first_reading']['notes'][0]
    note = tmp_path / item['note_path']
    if substitute == 'candidate_pool':
        item['source_path'] = data['candidate_pool']['artifact']
    elif substitute == 'query_log':
        item['source_path'] = 'knowledge_base/methodology_traces/literature_queries.md'
    elif substitute == 'note_copy':
        (tmp_path / item['source_path']).write_bytes(note.read_bytes())
    else:
        note.write_text(note.read_text().replace('latex_source', 'full_text_pdf'))
    item['source_sha256'] = hashlib.sha256((tmp_path / item['source_path']).read_bytes()).hexdigest()
    save(tmp_path, data)
    proc, result = run(tmp_path)
    assert proc.returncode == 1 and result['status'] == 'failed', result
    assert any('source' in error for error in result['findings'])


def test_duplicate_provider_cannot_independently_confirm_a_candidate(tmp_path: Path):
    data = fixture(tmp_path)
    path = tmp_path / 'artifacts/identity/candidate-0.json'
    record = json.loads(path.read_text())
    record['providers'].append({**record['providers'][0], 'provider': 'CATALOG'})
    path.write_text(json.dumps(record))
    digest = 'sha256:' + hashlib.sha256(path.read_bytes()).hexdigest()
    pool = data['candidate_pool']
    ref = pool['candidates'][0]['canonical_identity']['provenance']
    ref.update(record_ref='project://artifacts/identity/candidate-0.json#' + digest, record_sha256=digest)
    (tmp_path / pool['artifact']).write_text(json.dumps(pool['candidates']))
    save(tmp_path, data)
    proc, result = run(tmp_path)
    assert proc.returncode == 1 and result['status'] == 'failed', result
    assert any('duplicate provider' in error for error in result['findings'])


def test_missing_declared_citation_bytes_are_not_coverage(tmp_path: Path):
    data = fixture(tmp_path)
    (tmp_path / data['citation_graph']['seeds'][0]['artifacts']['citations']).unlink()
    proc, result = run(tmp_path)
    assert proc.returncode == 1 and result['status'] == 'incomplete', result


@pytest.mark.parametrize('change', ['provider', 'query', 'count', 'next', 'known_total', 'page', 'valid'])
def test_ledger_must_include_executed_seed_query(tmp_path: Path, change: str):
    fixture(tmp_path)
    run(tmp_path)
    sys.path.insert(0, str(GATE.parent))
    import check_workflow_literature
    request = json.loads((tmp_path / 'request.json').read_text())
    if change in {'next', 'page'}:
        sat = tmp_path / request['requirements']['saturation_path']
        data = json.loads(sat.read_text())
        row = data['providers']['inspire']['request_log'][0]
        if change == 'page':
            row['page_or_cursor'] = 'page:2'
        else:
            row['continuation'] = 'exhausted '
        save(tmp_path, data)
    request['observations'] = [{'action': 'discover.seed_search',
        'provider': 'arxiv' if change == 'provider' else 'inspire',
        'query': 'different' if change == 'query' else 'test query',
        'returned_count': 49 if change == 'count' else 50, 'has_more': change == 'next',
        'total_count': 100 if change == 'known_total' else None}]
    result = check_workflow_literature.evaluate(request)
    assert result['status'] == ('passed' if change == 'valid' else 'failed'), result


def test_pinned_project_display_url_binds_actual_file(tmp_path: Path):
    data = fixture(tmp_path)
    doc = tmp_path / 'sources/local_record.txt'
    doc.write_text('Local record')
    pool = data['candidate_pool']
    pool['candidates'][0]['canonical_identity']['url'] = 'project://sources/local_record.txt#sha256:' + hashlib.sha256(doc.read_bytes()).hexdigest()
    (tmp_path / pool['artifact']).write_text(json.dumps(pool['candidates']))
    save(tmp_path, data)
    proc, result = run(tmp_path)
    assert proc.returncode == 0, result
    assert any(i['path'] == 'sources/local_record.txt' for i in result['inputs'])
    doc.write_text('Changed')
    assert run(tmp_path)[1]['status'] == 'failed'


def test_empty_note_field_does_not_capture_following_bullet(tmp_path: Path):
    fixture(tmp_path)
    note = tmp_path / 'knowledge_base/literature/core.md'
    text = note.read_text()
    key = '- Central equations/assumptions extracted:'
    before, rest = text.split(key)
    note.write_text(before + key + '\n' + rest.split('\n', 1)[1])
    proc, result = run(tmp_path)
    assert proc.returncode == 1 and result['status'] == 'failed', result


@pytest.mark.parametrize('seed_total', [50, 51])
def test_later_search_cannot_reduce_or_inflate_seed_count(tmp_path: Path, seed_total: int):
    data = fixture(tmp_path)
    provider = data['providers']['inspire']
    provider.update(queries=['test query', 'expansion'], returned_count=51, total_count=51,
                    total_count_unknown=False, execution_bounds={'max_requests': 2, 'max_records': 51})
    provider['request_log'].append({'query': 'expansion', 'page_or_cursor': 'page:1',
                                    'returned_count': 1, 'continuation': 'exhausted'})
    save(tmp_path, data)
    run(tmp_path)
    sys.path.insert(0, str(GATE.parent))
    import check_workflow_literature
    request = json.loads((tmp_path / 'request.json').read_text())
    request['observations'] = [{'action': 'discover.seed_search', 'provider': 'inspire', 'query': 'test query',
                                'returned_count': 50, 'has_more': False, 'total_count': seed_total}]
    result = check_workflow_literature.evaluate(request)
    assert result['status'] == ('passed' if seed_total == 50 else 'failed'), result


def test_declared_paper_identifier_must_agree_with_reference_key(tmp_path: Path):
    fixture(tmp_path)
    sys.path.insert(0, str(GATE.parent))
    from check_knowledge_layers import _validate_literature_note
    from workflow_literature_reads import ObservedNote
    path = tmp_path / 'knowledge_base/literature/core.md'
    note = path.read_text().replace('provider:catalog:core-1', 'provider:inspire:1').replace(
        'RefKey: demo-ref', 'RefKey: recid-2\nINSPIRE recid: 2\nCitekey: Test')
    errors = _validate_literature_note(ObservedNote(str(path), note.encode()), require_reading_evidence=True)
    assert any('Paper ID conflicts' in error for error in errors)
