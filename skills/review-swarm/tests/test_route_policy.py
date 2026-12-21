"""Dispatch permissions apply independently of optional prompt/retry settings."""
import json
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/bin"))
import run_multi_task as launcher


def roster(root, **families):
    path = root / ".nullius/agents.json"
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text(json.dumps({"version": 1, "families": families}))
    return path


@pytest.fixture()
def project(tmp_path, monkeypatch):
    root = tmp_path / "project"
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    roster(tmp_path / "home", blocked={"runner": "claude-cli", "available": False,
                                 "models": {"default": "test-model"}})
    roster(root, blocked={"runner": "opencode", "models": {"default": "p/renamed"}},
           other={"runner": "opencode", "models": {"default": "p/model-two"}})
    (root / ".nullius/HARNESS").touch()
    monkeypatch.setenv("REVIEW_SWARM_NO_AUTO_CONFIG", "1")
    monkeypatch.setattr(launcher, "_agents_runner_available", lambda runner: True)
    return root


@pytest.mark.parametrize("spec", ["family:blocked", "p/renamed", "claude/anything",
                                 "p/blocked-large", "p/test-model", "family:other", "p/model-two"])
def test_deny_without_review_options(project, spec):
    with pytest.raises(ValueError, match="unavailable|host"):
        launcher.authorize_model(spec, start=project, host_family="other")


def test_project_without_git_and_explicit_override(project, tmp_path):
    assert launcher.authorize_model("family:other", start=project) == "p/model-two"
    extra = roster(tmp_path, replacement={"runner": "opencode", "models": {"default": "p/renamed"}})
    with pytest.raises(ValueError, match="unavailable"):
        launcher.authorize_model("family:replacement", start=project, agents_file=str(extra))
