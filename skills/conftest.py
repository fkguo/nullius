"""Keep offline launcher fixtures independent of real reviewer identities and credentials."""
from pathlib import Path

import pytest


@pytest.fixture(autouse=True)
def isolated_review_home(request, monkeypatch, tmp_path_factory):
    # This integration test invokes the workspace package manager, which
    # needs its installed version cache and never dispatches reviewers.
    if not request.path.is_relative_to(Path(__file__).parent) or request.path.name == "test_literature_workflow_plan.py":
        return
    if request.path.relative_to(Path(__file__).parent).parts[0] in {
        "review-swarm", "derivation-verify", "research-team", "paper-reviser", "research-writer",
    }:
        home = str(tmp_path_factory.mktemp("review-home"))
        monkeypatch.setenv("HOME", home)
        monkeypatch.setenv("USERPROFILE", home)
