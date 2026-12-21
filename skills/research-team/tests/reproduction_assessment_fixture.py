"""Deterministic examiner transport witness; never an independent scientific review."""
import json
import subprocess
import sys
from pathlib import Path

ASSESSOR = Path(__file__).resolve().parents[1] / "scripts/bin/assess_independent_reproduction.py"


def create_assessment(proj, tag, ev_a, ev_b, model="claude/fixture"):
    launcher = proj / "fixture_assessor_launcher.py"
    backend = proj / "fixture_assessor_backend.py"
    backend.write_text('''import argparse,json,sys
p=argparse.ArgumentParser();p.add_argument("--prompt-file",dest="prompt");p.add_argument("--model",dest="models");p.add_argument("--out");a,_=p.parse_known_args();a.models="claude/"+a.models
packet=json.load(open(a.prompt)); records=[]
for i,d in enumerate(packet["derivations"]):
 source=d["derivation"]
 records.append({"index":i,"input_independent":a.models!="claude/contaminated","execution_independent":True,"construction_independent":a.models!="claude/rerun","method_applicable":a.models!="claude/method-defect","diagnostic":a.models!="claude/non-diagnostic","unresolved_defects":[],"evidence":{axis:{"source_span":d["construction_body"] if axis=="construction" else source,"reason":"Offline examiner witness inspected the exact raw-input sum construction and observed execution for "+axis} for axis in ("input","execution","construction","applicability","diagnostic")}})
result={"methods":["independent direct sum","independent direct sum"],"families":["fixture"],"independence_assessments":records}
if a.models=="claude/methods-absent": result.pop("methods")
if a.models=="claude/methods-empty": result["methods"]=[]
if a.models=="claude/methods-boolean": result["methods"]=True
if a.models=="claude/methods-blank": result["methods"]=[" ", "another description"]
if a.models=="claude/families-invalid": result["families"]=[{}]
if a.models=="claude/methods-renamed": result["methods"]=["first label", "other label"]
if a.models=="claude/missing-construction": records[0]["evidence"].pop("construction")
response=json.dumps(result)
if a.models=="claude/two-replies": response+=response
if a.models=="claude/repeated-key": response=response.replace('"input_independent": true','"input_independent": false, "input_independent": true')
open(a.out,"w").write(response)
if a.models=="claude/failure":sys.exit(1)
''', encoding="utf-8")
    backend_shell = proj / "fixture_assessor_backend.sh"
    backend_shell.write_text("#!/usr/bin/env bash\nexec " + repr(sys.executable) + " " + repr(str(backend)) + ' "$@"\n')
    backend_shell.chmod(0o755)
    common_bin = Path(__file__).resolve().parents[2] / "review-swarm/scripts/bin"
    launcher.write_text("import sys,os\nsys.path.insert(0," + repr(str(common_bin)) + ")\nimport run_multi_task\nos.environ['REVIEW_SWARM_NO_AUTO_CONFIG']='1'\nsys.argv += ['--claude-runner'," + repr(str(backend_shell)) + "]\nraise SystemExit(run_multi_task.main())\n",encoding="utf-8")
    out = proj / f"artifacts/runs/{tag}/research_team/independence_assessment.json"
    (proj / "fixture_assessor_invocation.json").write_text(json.dumps({"model": model, "runner": str(launcher)}))
    proc = subprocess.run([sys.executable, str(ASSESSOR), "--notes", str(proj / "notes.md"),
        "--project-root", str(proj), "--tag", tag, "--member-a", str(ev_a), "--member-b", str(ev_b),
        "--runner", str(launcher), "--model", model, "--context-tokens", "1000000", "--context-bytes", "800000", "--out", str(out)], cwd=proj, capture_output=True, text=True)
    return proc, out


def blind_report(results='{"aggregate":"42","estimate":"42.0001"}'):
    from test_convergence_gate_json import _team_report
    text = _team_report(deriv_comp="unavailable", comp_comp="unavailable")
    return text.replace("## Verdict", f"Blind results: {results}\n\n## Verdict")


def prepare_comparison(project):
    config = project / "research_team_config.json"
    cfg = json.loads(config.read_text())
    cfg.setdefault("independent_reproduction", {})["comparison"] = "comparison.json"
    config.write_text(json.dumps(cfg))
    (project / "comparison.json").write_text(json.dumps({
        "candidate": "withheld.json", "criteria": {"aggregate": {"mode": "exact"},
            "estimate": {"mode": "absolute", "tolerance": "0.0001", "error_scale": "0.001"}}}))
    (project / "withheld.json").write_text('{"aggregate":"42","estimate":"42.0000"}')
