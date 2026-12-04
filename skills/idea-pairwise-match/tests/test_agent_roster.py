"""Tests for the third-party agent roster: parsing and validation of
agents.json (schema version 1), the discovery order (explicit path, project
walk-up, user level, built-in pure-native), and the degraded native subagent
panel that runs when the roster cannot field the cross-family floor.

All roster fixtures are inline in this file by design: the tests must not
depend on any roster template shipped elsewhere in the repository. The one
deliberate exception is test_shipped_example_file_still_parses below: its
purpose IS to lock the shipped docs/examples/agents.example.json against
this parser specifically (review-swarm and derivation-verify each parse
that same file with their own separate, self-contained parser, so neither
of those regression-locks run_panel.parse_roster).
"""

import json
import os
from pathlib import Path

import pytest

import assemble_match
import commit_criteria
import run_panel

from test_run_panel_mock import (
    CAMPAIGN_ID,
    GEMINI_ABSENT_REASON,
    IDEA_A,
    IDEA_B,
    ROSTER,
    STUB_SOURCE,
    assemble_collected_panel,
    build_materials,
    fake_cli_path_env,
    run_panel_cli,
    runner_arg,
    write_roster,
)


def make_roster(**overrides):
    roster = json.loads(json.dumps(ROSTER))
    roster.update(overrides)
    return roster


# ---------------------------------------------------------------------------
# Roster parsing and validation (in-process)
# ---------------------------------------------------------------------------

def test_shipped_example_file_still_parses():
    # The documented convention (docs/AGENTS_FILE.md) is that a roster file
    # may carry a top-level "_notes" comment key; the shipped example uses
    # exactly that. This is the regression lock for that specific fact: it
    # previously failed here (unknown top-level keys: _notes) before _notes
    # was added to parse_roster's allowed top-level key set.
    #
    # In-repo vs standalone install, matching review-swarm's own
    # test_agents_file.py pattern for the same shared fixture: a missing
    # file in an in-repo run is a real failure (the lock silently stops
    # locking anything), not something to quietly skip past.
    repo_root = Path(__file__).resolve().parents[3]
    example_path = repo_root / "docs" / "examples" / "agents.example.json"
    in_repo = (repo_root / "meta" / "ECOSYSTEM_DEV_CONTRACT.md").is_file()
    if not example_path.is_file():
        if in_repo:
            pytest.fail("in-repo run but the shared template fixture is missing: %s" % example_path)
        pytest.skip("standalone skill install: shipped example not present at %s" % example_path)
    example = json.loads(example_path.read_text(encoding="utf-8"))
    parsed = run_panel.parse_roster(example, str(example_path))
    assert "claude" in parsed["families"]


def test_parse_roster_full_v1_fixture():
    parsed = run_panel.parse_roster(ROSTER, "inline fixture")
    assert parsed["cross_family_minimum"] == 3
    families = parsed["families"]
    assert list(families) == ["claude", "gpt", "glm", "kimi", "gemini"]
    assert families["claude"] == {
        "runner": "native", "model": "fable", "available": True, "notes": "",
    }
    assert families["gpt"]["runner"] == "codex"
    assert families["gpt"]["model"] == "gpt-5.6-terra"
    assert families["glm"]["runner"] == "opencode"
    assert families["glm"]["model"] == "zhipuai-coding-plan/glm-5.2"
    assert families["kimi"]["runner"] == "kimi"
    assert families["kimi"]["model"] == "kimi-code/kimi-for-coding"
    # An unavailable family may omit its models object entirely (the finalized
    # schema's gemini entry does); it can never be invoked anyway.
    assert families["gemini"]["available"] is False
    assert families["gemini"]["model"] is None
    assert "no local access" in families["gemini"]["notes"]


def test_builtin_roster_is_pure_native_and_parses():
    # The built-in seat is labeled "host": the script cannot verify which
    # model family the host is, so it does not guess one.
    parsed = run_panel.parse_roster(run_panel.builtin_roster(), "built-in")
    assert list(parsed["families"]) == ["host"]
    assert parsed["families"]["host"]["runner"] == "native"
    assert parsed["cross_family_minimum"] == run_panel.MIN_FAMILIES


@pytest.mark.parametrize(
    "mutate, expected",
    [
        (lambda r: r.update(version=2), "version must be the integer 1"),
        # In Python, True == 1 and 1.0 == 1; the parser must reject both.
        (lambda r: r.update(version=True), "version must be the integer 1"),
        (lambda r: r.update(version=1.0), "version must be the integer 1"),
        (lambda r: r.update(extra=1), "unknown top-level keys"),
        (lambda r: r.update(families={}), "non-empty object"),
        (
            lambda r: r["families"].__setitem__(
                "qwen", {"runner": "warp-drive", "models": {"default": "q1"}}
            ),
            "runner must be one of",
        ),
        (
            lambda r: r["families"].__setitem__("gpt", {"runner": "codex", "models": {"fast": "x"}}),
            'must carry a "default" entry',
        ),
        (
            lambda r: r["families"]["kimi"]["models"].__setitem__(
                "default", "<CONFIRM-FROM-RUNNER>"
            ),
            "plain model string",
        ),
        (
            lambda r: r["families"].__setitem__(
                "second-host", {"runner": "native", "models": {"default": "x"}}
            ),
            "exactly one native seat",
        ),
        (
            lambda r: r["families"].__setitem__(
                "BadLabel", {"runner": "codex", "models": {"default": "x"}}
            ),
            "family label",
        ),
        # A trailing newline must fail: with re.match, the pattern's $ would
        # tolerate it while the engine-side JS regex rejects it.
        (
            lambda r: r["families"].__setitem__(
                "qwen\n", {"runner": "codex", "models": {"default": "x"}}
            ),
            "family label",
        ),
        (
            lambda r: r["families"]["gpt"]["models"].__setitem__(
                "default", "gpt-5.6-terra\n"
            ),
            "plain model string",
        ),
        (
            lambda r: r["families"]["gpt"].__setitem__("surprise", 1),
            "unknown keys",
        ),
        (
            lambda r: r["policy"].__setitem__("cross_family_minimum", 2),
            "cannot lower it",
        ),
        (
            lambda r: r["policy"].__setitem__("when_below_minimum", "substitute"),
            "when_below_minimum",
        ),
        (
            lambda r: r["policy"].__setitem__("surprise", 1),
            "policy has unknown keys",
        ),
    ],
)
def test_parse_roster_rejects_bad_shapes(mutate, expected):
    roster = make_roster()
    mutate(roster)
    with pytest.raises(run_panel.PanelError, match=expected):
        run_panel.parse_roster(roster, "inline fixture")


def test_parse_roster_accepts_minimum_above_the_floor():
    roster = make_roster()
    roster["policy"]["cross_family_minimum"] = 4
    parsed = run_panel.parse_roster(roster, "inline fixture")
    assert parsed["cross_family_minimum"] == 4


def test_parse_roster_rejects_two_families_on_one_dedicated_runner():
    # docs/AGENTS_FILE.md: one dedicated (non-opencode) execution route is
    # one model family. Two family labels both declaring "kimi" -- even
    # with distinct models -- must be rejected at parse time; the fix is
    # one family with several model tiers, not two families.
    roster = make_roster()
    roster["families"]["glm"] = {
        "runner": "kimi",
        "models": {"default": "a-different-kimi-model"},
    }
    with pytest.raises(run_panel.PanelError, match="dedicated runner 'kimi'"):
        run_panel.parse_roster(roster, "inline fixture")


def test_parse_roster_rejects_two_families_on_the_identical_runner_model_pair():
    # Even on opencode (the multi-provider gateway exempt from the
    # dedicated-runner rule above), two families resolving to the exact
    # same (runner, model) pair are one physical family counted twice.
    roster = make_roster()
    roster["families"]["kimi"] = dict(roster["families"]["glm"])
    with pytest.raises(
        run_panel.PanelError,
        match=r"identical \(runner, model\) pair \(opencode, zhipuai-coding-plan/glm-5\.2\)",
    ):
        run_panel.parse_roster(roster, "inline fixture")


def test_parse_roster_allows_one_family_repeating_a_model_across_its_own_tiers():
    # ONE family listing the same model string on two of its own tiers is
    # legal: a family is one backend, and duplicate tiers cannot make it
    # count twice. (A previous revision falsely rejected this as a
    # families-['gpt','gpt'] cross-family collision; this is the regression
    # lock the fixing commit claimed but did not actually add -- added now.)
    roster = make_roster()
    roster["families"]["gpt"]["models"]["strong"] = (
        roster["families"]["gpt"]["models"]["default"]
    )
    parsed = run_panel.parse_roster(roster, "inline fixture")
    assert parsed["families"]["gpt"]["model"] == "gpt-5.6-terra"


def test_parse_roster_allows_two_families_on_opencode_with_distinct_models():
    # The stated exemption: opencode is a multi-provider gateway, so several
    # families legitimately share it with distinct models.
    roster = make_roster()
    roster["families"]["kimi"] = {
        "runner": "opencode",
        "models": {"default": "a-distinct-opencode-model"},
    }
    parsed = run_panel.parse_roster(roster, "inline fixture")
    assert parsed["families"]["kimi"]["runner"] == "opencode"
    assert parsed["families"]["glm"]["runner"] == "opencode"


def test_parse_roster_rejects_identical_pair_on_a_non_default_tier():
    # The (runner, model) uniqueness check covers every declared tier, not
    # only "default": both families here are on the SAME runner (opencode,
    # the one runner kind allowed to host more than one family at all), and
    # kimi's non-default "strong" tier -- not its default -- is what
    # collides with glm's default. An operator selecting kimi's "strong"
    # tier via --model-spec would hit glm's exact backend+model the same
    # way two matching defaults would. review-swarm's own separate parser
    # for this same agents.json contract already checks every tier; this
    # keeps idea-pairwise-match's parser consistent with it.
    roster = make_roster()
    roster["families"]["kimi"] = {
        "runner": "opencode",
        "models": {
            "default": "a-distinct-opencode-model",
            "strong": roster["families"]["glm"]["models"]["default"],
        },
    }
    with pytest.raises(
        run_panel.PanelError,
        match=r"identical \(runner, model\) pair \(opencode, zhipuai-coding-plan/glm-5\.2\)",
    ):
        run_panel.parse_roster(roster, "inline fixture")


def test_parse_roster_rejects_a_non_string_model_value_without_crashing():
    # A malformed default (a list instead of a plain model string) must
    # raise the same graceful, roster-naming PanelError every other
    # malformed-shape case does -- not an uncaught TypeError from being
    # inserted, unvalidated, into the uniqueness dict's key.
    roster = make_roster()
    roster["families"]["gpt"]["models"]["default"] = ["not", "a", "string"]
    with pytest.raises(run_panel.PanelError, match=r"models\['default'\] must be a plain model string"):
        run_panel.parse_roster(roster, "inline fixture")


# ---------------------------------------------------------------------------
# Discovery order: explicit > project walk-up > user level > built-in
# ---------------------------------------------------------------------------

def roster_with_only(tmp_path, name, families):
    roster = {
        "version": 1,
        "families": families,
        "policy": {"cross_family_minimum": 3, "when_below_minimum": "native_subagents"},
    }
    path = tmp_path / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(roster), encoding="utf-8")
    return path


def discovery_layout(tmp_path):
    """A project tree (a git repository root, as docs/AGENTS_FILE.md defines
    the project) with a materials directory three levels below the project
    root, plus a separate home directory."""
    project = tmp_path / "project"
    materials = project / "campaign" / "matches" / "work"
    materials.mkdir(parents=True)
    (project / ".git").mkdir()
    home = tmp_path / "home"
    home.mkdir()
    return project, materials, home


CLI_FAMILIES = {"cli-only": {"runner": "codex", "models": {"default": "m1"}}}
PROJECT_FAMILIES = {"project-only": {"runner": "codex", "models": {"default": "m2"}}}
USER_FAMILIES = {"user-only": {"runner": "codex", "models": {"default": "m3"}}}


def test_explicit_roster_beats_project_and_user(tmp_path):
    project, materials, home = discovery_layout(tmp_path)
    explicit = roster_with_only(tmp_path, "explicit.json", CLI_FAMILIES)
    roster_with_only(project, ".nullius/agents.json", PROJECT_FAMILIES)
    roster_with_only(home, ".nullius/agents.json", USER_FAMILIES)
    roster, source, path = run_panel.resolve_roster(explicit, materials, home=home)
    assert source == "explicit"
    assert path == explicit
    assert list(roster["families"]) == ["cli-only"]


def test_project_roster_beats_user_roster(tmp_path):
    project, materials, home = discovery_layout(tmp_path)
    project_path = roster_with_only(project, ".nullius/agents.json", PROJECT_FAMILIES)
    roster_with_only(home, ".nullius/agents.json", USER_FAMILIES)
    roster, source, path = run_panel.resolve_roster(None, materials, home=home)
    assert source == "project"
    assert path == project_path
    assert list(roster["families"]) == ["project-only"]


def test_user_roster_when_no_project_file(tmp_path):
    _project, materials, home = discovery_layout(tmp_path)
    user_path = roster_with_only(home, ".nullius/agents.json", USER_FAMILIES)
    roster, source, path = run_panel.resolve_roster(None, materials, home=home)
    assert source == "user"
    assert path == user_path
    assert list(roster["families"]) == ["user-only"]


def test_missing_files_fall_back_to_builtin_without_error(tmp_path):
    _project, materials, home = discovery_layout(tmp_path)
    roster, source, path = run_panel.resolve_roster(None, materials, home=home)
    assert source == "builtin"
    assert path is None
    assert list(roster["families"]) == ["host"]


def test_project_roster_is_read_at_the_git_root_only(tmp_path):
    project, materials, home = discovery_layout(tmp_path)
    # docs/AGENTS_FILE.md defines the project-level roster as
    # <project>/.nullius/agents.json at the git root. An extra
    # .nullius/agents.json in an inner directory is not a documented
    # location and is ignored; the git root's file is the one used.
    root_path = roster_with_only(project, ".nullius/agents.json", PROJECT_FAMILIES)
    roster_with_only(project / "campaign", ".nullius/agents.json", CLI_FAMILIES)
    roster, source, path = run_panel.resolve_roster(None, materials, home=home)
    assert source == "project"
    assert path == root_path
    assert list(roster["families"]) == ["project-only"]


def test_walkup_stops_at_the_git_boundary(tmp_path):
    # docs/AGENTS_FILE.md defines the project root as the first ancestor
    # containing .git; a roster ABOVE that boundary belongs to some other
    # context and must not be swallowed as source="project". The user-level
    # roster applies in its normal place in the discovery order instead.
    outer = tmp_path / "outer"
    materials = outer / "repo" / "campaign" / "work"
    materials.mkdir(parents=True)
    (outer / "repo" / ".git").mkdir()
    roster_with_only(outer, ".nullius/agents.json", PROJECT_FAMILIES)
    home = tmp_path / "home"
    home.mkdir()
    user_path = roster_with_only(home, ".nullius/agents.json", USER_FAMILIES)
    roster, source, path = run_panel.resolve_roster(None, materials, home=home)
    assert source == "user"
    assert path == user_path
    assert list(roster["families"]) == ["user-only"]


def test_walkup_outside_any_git_project_never_claims_a_project_roster(tmp_path):
    # A materials directory that is not inside any git project has no
    # project-level roster at all. In particular, when the walk-up passes
    # through $HOME, the user-level ~/.nullius/agents.json must be found as
    # source="user" (its normal place in the order), never re-labeled
    # "project" by the unbounded walk.
    home = tmp_path / "home"
    materials = home / "work" / "campaign" / "materials"
    materials.mkdir(parents=True)
    user_path = roster_with_only(home, ".nullius/agents.json", USER_FAMILIES)
    roster, source, path = run_panel.resolve_roster(None, materials, home=home)
    assert source == "user"
    assert path == user_path
    assert list(roster["families"]) == ["user-only"]


def test_home_as_git_repo_reports_its_roster_as_user_level(tmp_path):
    # A $HOME that is itself a git repository (a dotfiles repo with ~/.git)
    # makes the .git-bounded walk land exactly on ~/.nullius/agents.json.
    # That file is the USER-level roster -- machine-local configuration,
    # normally untracked -- whatever repository happens to contain $HOME,
    # so it must be reported as source="user", never relabeled "project".
    # resolve_roster detects this by file identity (samefile), so a symlink
    # alias of the same file cannot dodge the check.
    home = tmp_path / "home"
    materials = home / "work" / "campaign" / "materials"
    materials.mkdir(parents=True)
    (home / ".git").mkdir()
    user_path = roster_with_only(home, ".nullius/agents.json", USER_FAMILIES)
    roster, source, path = run_panel.resolve_roster(None, materials, home=home)
    assert source == "user"
    assert path == user_path
    assert list(roster["families"]) == ["user-only"]


def test_unresolvable_home_never_breaks_a_valid_project_resolution(tmp_path, monkeypatch):
    # The user path is the LOWER-priority discovery source: probing it (for
    # the samefile identity check) must never be able to break a valid
    # project resolution. Path.home() raises RuntimeError when the home
    # directory cannot be resolved; with a project roster present, that
    # failure means only "the identity probe cannot match" -- the project
    # roster is returned exactly as if the user file did not exist.
    project, materials, _home = discovery_layout(tmp_path)
    root_path = roster_with_only(project, ".nullius/agents.json", PROJECT_FAMILIES)

    def raising_home():
        raise RuntimeError("could not determine home directory")

    monkeypatch.setattr(run_panel.Path, "home", staticmethod(raising_home))
    roster, source, path = run_panel.resolve_roster(None, materials, home=None)
    assert source == "project"
    assert path == root_path
    assert list(roster["families"]) == ["project-only"]


def test_failing_identity_probe_keeps_the_project_label(tmp_path, monkeypatch):
    # Same guarantee one layer down: if os.path.samefile itself raises (a
    # permissions problem, a filesystem race), the probe result is "not the
    # user file" and the project resolution proceeds untouched.
    project, materials, home = discovery_layout(tmp_path)
    root_path = roster_with_only(project, ".nullius/agents.json", PROJECT_FAMILIES)
    roster_with_only(home, ".nullius/agents.json", USER_FAMILIES)

    def raising_samefile(a, b):
        raise OSError("probe failed")

    monkeypatch.setattr(run_panel.os.path, "samefile", raising_samefile)
    roster, source, path = run_panel.resolve_roster(None, materials, home=home)
    assert source == "project"
    assert path == root_path
    assert list(roster["families"]) == ["project-only"]


def test_project_roster_symlinked_to_the_user_file_is_user_level(tmp_path):
    # The samefile identity check is claimed to cover aliases: a project
    # whose .nullius/agents.json is a SYMLINK to ~/.nullius/agents.json is
    # one physical file wearing two paths, and the roster content genuinely
    # comes from the user-level machine configuration -- so the honest
    # source label is "user" here too. This pins the alias claim with its
    # own test, distinct from the HOME-as-git-repo case above.
    project, materials, home = discovery_layout(tmp_path)
    user_path = roster_with_only(home, ".nullius/agents.json", USER_FAMILIES)
    link_dir = project / ".nullius"
    link_dir.mkdir()
    (link_dir / "agents.json").symlink_to(user_path)
    roster, source, path = run_panel.resolve_roster(None, materials, home=home)
    assert source == "user"
    assert path == user_path
    assert list(roster["families"]) == ["user-only"]


def test_git_file_counts_as_the_project_boundary(tmp_path):
    # In a linked git worktree, .git is a FILE ("gitdir: ..."), not a
    # directory. It must anchor project discovery exactly like a .git
    # directory -- this locks the .exists() check against a future
    # refactor to .is_dir().
    project = tmp_path / "worktree"
    materials = project / "campaign" / "work"
    materials.mkdir(parents=True)
    (project / ".git").write_text("gitdir: /somewhere/else\n", encoding="utf-8")
    root_path = roster_with_only(project, ".nullius/agents.json", PROJECT_FAMILIES)
    home = tmp_path / "home"
    home.mkdir()
    roster_with_only(home, ".nullius/agents.json", USER_FAMILIES)
    roster, source, path = run_panel.resolve_roster(None, materials, home=home)
    assert source == "project"
    assert path == root_path
    assert list(roster["families"]) == ["project-only"]


def test_explicit_roster_must_exist(tmp_path):
    _project, materials, home = discovery_layout(tmp_path)
    with pytest.raises(run_panel.PanelError, match="cannot read roster"):
        run_panel.resolve_roster(tmp_path / "missing.json", materials, home=home)


def test_invalid_discovered_roster_is_a_loud_error(tmp_path):
    # A roster file that exists but is broken must stop the run naming the
    # file, never silently fall through to the next discovery source.
    project, materials, home = discovery_layout(tmp_path)
    bad = project / ".nullius" / "agents.json"
    bad.parent.mkdir(parents=True)
    bad.write_text("{not json", encoding="utf-8")
    with pytest.raises(run_panel.PanelError, match="not valid JSON"):
        run_panel.resolve_roster(None, materials, home=home)


# ---------------------------------------------------------------------------
# Degraded native subagent panel (end to end)
# ---------------------------------------------------------------------------

VOTE_REPLY = (
    'Reply of seat %d.\n```json\n{"vote": "%s", "anchored_arguments": [], '
    '"unanchored_arguments_discarded": 0, "judge_prompt_sha256": "%s"}\n```\n'
)


def write_native_votes(tmp_path, votes, materials):
    # Each seat's reply carries its own seat marker (independent subagents
    # never produce byte-identical replies, and run_panel refuses them) and
    # echoes the judge-prompt body hash for the given materials, as the
    # binding block at the end of judge_prompt.md instructs a real subagent
    # to do.
    from test_run_panel_mock import compute_prompt_sha

    prompt_sha = compute_prompt_sha(materials)
    files = []
    for index, vote in enumerate(votes, start=1):
        path = tmp_path / ("native_reply_%d.txt" % index)
        path.write_text(VOTE_REPLY % (index, vote, prompt_sha), encoding="utf-8")
        files.append(path)
    return files


def native_vote_args(files):
    args = []
    for path in files:
        args += ["--native-vote", str(path)]
    return args


def test_no_roster_anywhere_degrades_with_guidance(tmp_path):
    # With no agents.json anywhere the built-in pure-native roster applies:
    # one available family, below the floor of three, so the run stops with
    # the degradation guidance and a report of the aborted attempt.
    materials, _ = build_materials(tmp_path)
    out_dir = tmp_path / "panel"
    result = run_panel_cli(materials, out_dir, [])
    assert result.returncode == 3
    assert "native_subagents" in result.stderr
    assert "--native-vote" in result.stderr
    assert (out_dir / "judge_prompt.md").is_file()
    report = json.loads((out_dir / "panel_run_report.json").read_text(encoding="utf-8"))
    assert report["panel_valid"] is False
    assert report["independence"] == "single_family"
    assert report["native_family"] == "host"
    assert report["seats_provided"] == 0
    assert report["roster"] == {"source": "builtin", "path": None}


def test_missing_runner_executables_degrade_to_native_seats(tmp_path):
    # docs/AGENTS_FILE.md: a family counts as USABLE when it is declared
    # available AND its runner's executable is actually present on the
    # machine (native always passes). The inline ROSTER declares native +
    # codex + opencode + kimi available, but with PATH pointing at an empty
    # directory none of the three CLI executables exists -- only the native
    # family is usable, which is below the floor of three. The panel must
    # honestly degrade to native subagent seats (exit 3 with the seat
    # guidance), not nominally run cross-family, watch every CLI seat fail
    # at run time, and terminate at the vote floor (exit 2).
    materials, _ = build_materials(tmp_path)
    roster = write_roster(tmp_path)
    empty_bin = tmp_path / "empty_bin"
    empty_bin.mkdir()
    out_dir = tmp_path / "panel"
    result = run_panel_cli(
        materials, out_dir, [], roster=roster,
        env_extra={"PATH": str(empty_bin)},
    )
    assert result.returncode == 3, result.stderr
    assert "native_subagents" in result.stderr
    assert "--native-vote" in result.stderr
    report = json.loads((out_dir / "panel_run_report.json").read_text(encoding="utf-8"))
    assert report["independence"] == "single_family"
    assert report["panel_valid"] is False
    reasons = {item["family"]: item["reason"] for item in report["absent"]}
    # The three CLI families are absent because their executables are not
    # present, per the usable definition; the roster-declared unavailable
    # family keeps its own reason.
    for family in ("gpt", "glm", "kimi"):
        assert "executable" in reasons[family], reasons[family]
    assert reasons["gemini"] == GEMINI_ABSENT_REASON


def test_unusable_requested_family_is_absent_up_front_and_never_invoked(tmp_path):
    # A cross-family panel that still fields the floor: the native seat is
    # injected and two families run through --runner overrides (an override
    # replaces the roster runner entirely, so the family stays usable
    # whatever is on PATH). The kimi family has no override and its CLI
    # executable is absent, so it is not usable: it must be recorded absent
    # up front with the executable reason, and its runner must never be
    # dispatched -- not invoked-and-failed with a runtime error as before.
    materials, _ = build_materials(tmp_path)
    roster = write_roster(tmp_path)
    stub_path = tmp_path / "stub_judge.py"
    stub_path.write_text(STUB_SOURCE, encoding="utf-8")
    injected = tmp_path / "native_reply.txt"
    from test_run_panel_mock import compute_prompt_sha
    injected.write_text(
        '{"vote": "a", "anchored_arguments": [], "unanchored_arguments_discarded": 0, '
        '"judge_prompt_sha256": "%s"}\n' % compute_prompt_sha(materials),
        encoding="utf-8",
    )
    empty_bin = tmp_path / "empty_bin"
    empty_bin.mkdir()
    out_dir = tmp_path / "panel"
    result = run_panel_cli(
        materials,
        out_dir,
        [
            "--native-vote", str(injected),
            "--runner", "gpt=" + runner_arg(stub_path, "a"),
            "--runner", "glm=" + runner_arg(stub_path, "b"),
        ],
        roster=roster,
        env_extra={"PATH": str(empty_bin)},
    )
    assert result.returncode == 0, result.stderr
    report = json.loads((out_dir / "panel_run_report.json").read_text(encoding="utf-8"))
    assert report["independence"] == "cross_family"
    assert report["families_present"] == ["claude", "glm", "gpt"]
    reasons = {item["family"]: item["reason"] for item in report["absent"]}
    assert "executable" in reasons["kimi"], reasons["kimi"]
    # Never dispatched: no attempt directory was created for the seat.
    assert not (out_dir / "raw" / "kimi").exists()


def test_native_panel_collects_three_seats_and_assembles(tmp_path):
    materials, commitment = build_materials(tmp_path)
    out_dir = tmp_path / "panel"
    files = write_native_votes(tmp_path, ["a", "a", "tie"], materials)
    result = run_panel_cli(materials, out_dir, native_vote_args(files))
    assert result.returncode == 0, result.stderr
    votes = sorted(path.name for path in (out_dir / "votes").glob("*.json"))
    assert votes == ["host_seat_1.json", "host_seat_2.json", "host_seat_3.json"]
    seat_two = json.loads(
        (out_dir / "votes" / "host_seat_2.json").read_text(encoding="utf-8")
    )
    assert seat_two["reviewer_family"] == "host"
    assert seat_two["seat"] == 2
    assert seat_two["model"] == "host/host-subagent"
    assert seat_two["commitment_hash"] == commitment["commitment_hash"]

    report = json.loads((out_dir / "panel_run_report.json").read_text(encoding="utf-8"))
    assert report["panel_valid"] is True
    assert report["independence"] == "single_family"
    assert report["independent_runners"] is False
    assert report["families_present"] == ["host"]
    assert report["seats_provided"] == 3
    assert report["seats_failed"] == []
    assert "single-family, degraded" in result.stdout

    campaign = tmp_path / "campaign"
    campaign.mkdir()
    _, artifact, tier, label = assemble_match.assemble(
        materials / "commitment.json",
        out_dir / "votes",
        campaign,
        CAMPAIGN_ID,
        IDEA_A,
        IDEA_B,
        materials_dir=materials,
    )
    assert assemble_match.validate_pairwise_match(artifact) == []
    assert artifact["panel_independence"]["mode"] == "single_family"
    assert artifact["panel_independence"]["families_present"] == ["host"]
    assert [entry["seat"] for entry in artifact["panel"]] == [1, 2, 3]
    assert artifact["independent_runners"] is False
    # Two votes for A, one tie, zero opposing votes: unanimous tier.
    assert artifact["outcome"]["winner"] == "a"
    assert tier == 10


@pytest.mark.parametrize("declared", [None, "actual-host-model"])
def test_native_panel_with_declared_unavailable_family_records_it(tmp_path, declared):
    # A roster whose only families are the native host and an unavailable
    # gemini seat cannot field the floor; the degradation report must keep the
    # unavailable family on record with the roster's reason.
    materials, _ = build_materials(tmp_path)
    roster = write_roster(
        tmp_path,
        {
            "version": 1,
            "families": {
                "claude": {"runner": "native", "models": {"default": "fable"}},
                "gemini": {
                    "runner": "gemini",
                    "available": False,
                    "notes": "no local access on this machine",
                },
            },
            "policy": {
                "cross_family_minimum": 3,
                "when_below_minimum": "native_subagents",
            },
        },
    )
    out_dir = tmp_path / "panel"
    files = write_native_votes(tmp_path, ["b", "b", "b"], materials)
    args = ["--families", "gemini"] + native_vote_args(files)
    if declared:
        args += ["--model-label", "claude=" + declared]
    result = run_panel_cli(materials, out_dir, args, roster=roster)
    assert result.returncode == 0, result.stderr
    report = json.loads((out_dir / "panel_run_report.json").read_text(encoding="utf-8"))
    assert report["independence"] == "single_family"
    assert report["families_requested"] == ["gemini"]
    assert report["families_present"] == ["claude"]
    assert report["absent"] == [{"family": "gemini", "reason": GEMINI_ABSENT_REASON}]
    expected = declared or "claude/host-subagent"
    for seat in range(1, 4):
        vote_path = out_dir / "votes" / ("claude_seat_%d.json" % seat)
        vote = json.loads(vote_path.read_text(encoding="utf-8"))
        assert (vote["reviewer_family"], vote["seat"], vote["model"]) == ("claude", seat, expected)
    artifact = assemble_collected_panel(tmp_path / "campaign", materials, out_dir)
    assert artifact["independent_runners"] is False
    assert artifact["panel_independence"]["mode"] == "single_family"
    assert [(v["reviewer_family"], v["seat"], v["model"]) for v in artifact["panel"]] == [
        ("claude", seat, expected) for seat in range(1, 4)
    ]


@pytest.mark.parametrize(("flags", "error"), [
    (["--model-label", "claude="], "must be nonblank"),
    (["--model-label", "claude= \t "], "must be nonblank"),
    (["--model-label", "claude=model-one", "--model-label", "claude=model-two"], "conflicting"),
    (["--model-label", "gpt=other-model"], "no voting seat"),
    (["--model-label", "foreign=model"], "unknown family"),
    (["--model-spec", "claude=other-model"], "unknown family"),
    (["--runner", "claude=/bin/true"], "unknown family"),
])
def test_degraded_subset_rejects_invalid_seat_options_before_writing_votes(tmp_path, flags, error):
    materials, _ = build_materials(tmp_path)
    roster = write_roster(tmp_path)
    files = write_native_votes(tmp_path, ["a", "b", "b"], materials)
    out_dir = tmp_path / "panel"
    result = run_panel_cli(
        materials, out_dir, ["--families", "gpt"] + flags + native_vote_args(files),
        roster=roster, env_extra={"PATH": str(tmp_path)},
    )
    assert result.returncode == 1
    assert error in result.stderr
    assert not (out_dir / "votes").exists()
    assert not (out_dir / "panel_run_report.json").exists()


@pytest.mark.parametrize(("subset", "label"), [
    ("gpt,glm,kimi", "claude=not-requested"),
    ("claude,gpt,glm,kimi", "claude=no-injected-reply"),
    ("gpt,glm,kimi,gemini", "gemini=unavailable"),
])
def test_cross_family_rejects_model_label_for_absent_seat(tmp_path, subset, label):
    materials, _ = build_materials(tmp_path)
    out_dir = tmp_path / "panel"
    result = run_panel_cli(
        materials, out_dir, ["--families", subset, "--model-label", label],
        roster=write_roster(tmp_path), env_extra=fake_cli_path_env(tmp_path),
    )
    assert result.returncode == 1
    assert "no voting seat" in result.stderr
    assert not (out_dir / "votes").exists()


def test_prompt_rendering_with_collection_flags_still_only_renders(tmp_path):
    materials, _ = build_materials(tmp_path)
    out_dir = tmp_path / "panel"
    result = run_panel_cli(
        materials, out_dir, ["--render-prompt-only", "--model-label", "host=model"],
    )
    assert result.returncode == 0, result.stderr
    assert (out_dir / "judge_prompt.md").is_file()
    assert not (out_dir / "votes").exists()


def test_native_panel_bad_seat_reply_fails_the_floor(tmp_path):
    materials, _ = build_materials(tmp_path)
    out_dir = tmp_path / "panel"
    files = write_native_votes(tmp_path, ["a", "a"], materials)
    garbage = tmp_path / "native_reply_3.txt"
    garbage.write_text("no json here at all\n", encoding="utf-8")
    result = run_panel_cli(materials, out_dir, native_vote_args(files + [garbage]))
    assert result.returncode == 2
    assert "match is terminated" in result.stderr
    report = json.loads((out_dir / "panel_run_report.json").read_text(encoding="utf-8"))
    assert report["panel_valid"] is False
    assert len(report["votes_collected"]) == 2
    assert len(report["seats_failed"]) == 1
    assert report["seats_failed"][0]["seat"] == 3
    assert "no JSON object" in report["seats_failed"][0]["reason"]


def test_native_panel_seat_without_prompt_echo_fails_that_seat(tmp_path):
    # The degraded collector implements the echo verification separately
    # from the cross-family injected seat; this locks that path too. A seat
    # whose reply omits the judge_prompt_sha256 echo fails with a recorded
    # reason, exactly like any other malformed reply, and a seat echoing a
    # different rendering's hash fails with the mismatch reason.
    materials, _ = build_materials(tmp_path)
    out_dir = tmp_path / "panel"
    files = write_native_votes(tmp_path, ["a", "a"], materials)
    no_echo = tmp_path / "native_reply_no_echo.txt"
    no_echo.write_text(
        '{"vote": "a", "anchored_arguments": [], "unanchored_arguments_discarded": 0}\n',
        encoding="utf-8",
    )
    wrong_echo = tmp_path / "native_reply_wrong_echo.txt"
    wrong_echo.write_text(
        '{"vote": "a", "anchored_arguments": [], "unanchored_arguments_discarded": 0, '
        '"judge_prompt_sha256": "sha256:%s"}\n' % ("0" * 64),
        encoding="utf-8",
    )
    result = run_panel_cli(
        materials, out_dir, native_vote_args(files + [no_echo, wrong_echo])
    )
    assert result.returncode == 2
    report = json.loads((out_dir / "panel_run_report.json").read_text(encoding="utf-8"))
    assert report["panel_valid"] is False
    assert len(report["votes_collected"]) == 2
    reasons = {item["seat"]: item["reason"] for item in report["seats_failed"]}
    assert "no judge_prompt_sha256 echo" in reasons[3]
    assert "formed against a different prompt" in reasons[4]


def test_native_panel_refuses_runner_overrides(tmp_path):
    materials, _ = build_materials(tmp_path)
    files = write_native_votes(tmp_path, ["a", "a", "a"], materials)
    result = run_panel_cli(
        materials,
        tmp_path / "panel",
        ["--runner", "host=echo {prompt}"] + native_vote_args(files),
    )
    assert result.returncode == 1
    assert "take no --runner" in result.stderr


def test_native_seat_reply_hash_is_over_raw_bytes(tmp_path):
    # The recorded reply_sha256 is the sha256 of the file's raw bytes: a
    # reply with CRLF line endings hashes as written, without newline
    # translation.
    import hashlib

    materials, _ = build_materials(tmp_path)
    out_dir = tmp_path / "panel"
    files = write_native_votes(tmp_path, ["a", "a"], materials)
    from test_run_panel_mock import compute_prompt_sha
    crlf = tmp_path / "native_reply_crlf.txt"
    crlf.write_bytes(
        (VOTE_REPLY % (3, "tie", compute_prompt_sha(materials)))
        .replace("\n", "\r\n")
        .encode("utf-8")
    )
    result = run_panel_cli(materials, out_dir, native_vote_args(files + [crlf]))
    assert result.returncode == 0, result.stderr
    seat_three = json.loads(
        (out_dir / "votes" / "host_seat_3.json").read_text(encoding="utf-8")
    )
    expected = hashlib.sha256(crlf.read_bytes()).hexdigest()
    assert seat_three["collection"]["reply_sha256"] == "sha256:" + expected


def test_native_seat_that_is_not_utf8_fails_that_seat_only(tmp_path):
    # A reply that is not UTF-8 text fails its own seat with a recorded
    # reason; it does not crash the run. With only two valid seats left the
    # panel then fails the floor.
    materials, _ = build_materials(tmp_path)
    out_dir = tmp_path / "panel"
    files = write_native_votes(tmp_path, ["a", "a"], materials)
    binary = tmp_path / "native_reply_binary.txt"
    binary.write_bytes(b"\xff\xfe\x00 not text")
    result = run_panel_cli(materials, out_dir, native_vote_args(files + [binary]))
    assert result.returncode == 2
    report = json.loads((out_dir / "panel_run_report.json").read_text(encoding="utf-8"))
    assert len(report["seats_failed"]) == 1
    assert "not UTF-8 text" in report["seats_failed"][0]["reason"]


def test_cross_family_native_vote_that_is_not_utf8_is_absent(tmp_path):
    # The cross-family native seat handles a non-UTF-8 reply the same way:
    # the family is absent with the read failure as the reason.
    materials, _ = build_materials(tmp_path)
    roster = write_roster(tmp_path)
    stub_path = tmp_path / "stub_judge.py"
    stub_path.write_text(STUB_SOURCE, encoding="utf-8")
    binary = tmp_path / "native_reply_binary.txt"
    binary.write_bytes(b"\xff\xfe\x00 not text")
    out_dir = tmp_path / "panel"
    result = run_panel_cli(
        materials,
        out_dir,
        [
            "--native-vote", str(binary),
            "--runner", "gpt=" + runner_arg(stub_path, "a"),
            "--runner", "glm=" + runner_arg(stub_path, "b"),
            "--runner", "kimi=" + runner_arg(stub_path, "a"),
        ],
        roster=roster,
    )
    assert result.returncode == 0, result.stderr
    report = json.loads((out_dir / "panel_run_report.json").read_text(encoding="utf-8"))
    reasons = {item["family"]: item["reason"] for item in report["absent"]}
    assert "as UTF-8 text" in reasons["claude"]


def test_native_panel_refuses_reused_reply_file(tmp_path):
    # One reply wearing three seat numbers is not a panel; the same file
    # given twice is refused before any seat is stored.
    materials, _ = build_materials(tmp_path)
    files = write_native_votes(tmp_path, ["a", "a"], materials)
    result = run_panel_cli(
        materials,
        tmp_path / "panel",
        native_vote_args([files[0], files[1], files[0]]),
    )
    assert result.returncode == 1
    assert "every seat needs its own" in result.stderr


def test_native_panel_refuses_byte_identical_replies(tmp_path):
    materials, _ = build_materials(tmp_path)
    files = write_native_votes(tmp_path, ["a", "a", "tie"], materials)
    clone = tmp_path / "native_reply_clone.txt"
    clone.write_text(files[0].read_text(encoding="utf-8"), encoding="utf-8")
    result = run_panel_cli(
        materials,
        tmp_path / "panel",
        native_vote_args([files[0], files[1], clone]),
    )
    assert result.returncode == 1
    assert "byte-identical" in result.stderr
    # Refusal happens before any seat is written: no vote files appear.
    assert not (tmp_path / "panel" / "votes").exists()


def test_failed_rerun_never_leaves_an_assemblable_hybrid(tmp_path):
    # A valid degraded panel is run and its report written; later reruns into
    # the same directory are refused for different reasons at different
    # points (a duplicated reply's content, the same file given twice, a
    # roster usage error). Every refused rerun must have invalidated the
    # earlier report already, so the directory can never present the previous
    # run's votes under a panel_valid report while the materials may have
    # changed; assembly then refuses for want of a report.
    materials, _ = build_materials(tmp_path)
    out_dir = tmp_path / "panel"
    files = write_native_votes(tmp_path, ["a", "a", "tie"], materials)

    def valid_run():
        result = run_panel_cli(materials, out_dir, native_vote_args(files))
        assert result.returncode == 0, result.stderr
        assert (out_dir / "panel_run_report.json").is_file()

    def assert_not_assemblable():
        campaign = tmp_path / "campaign"
        if not campaign.is_dir():
            campaign.mkdir()
        with pytest.raises(assemble_match.MatchError, match="panel run report not found"):
            assemble_match.assemble(
                materials / "commitment.json",
                out_dir / "votes",
                campaign,
                CAMPAIGN_ID,
                IDEA_A,
                IDEA_B,
                materials_dir=materials,
            )

    # Refusal during reply validation: byte-identical contents.
    valid_run()
    clone = tmp_path / "native_reply_clone.txt"
    clone.write_text(files[0].read_text(encoding="utf-8"), encoding="utf-8")
    rerun = run_panel_cli(
        materials, out_dir, native_vote_args([files[0], files[1], clone])
    )
    assert rerun.returncode == 1
    assert "byte-identical" in rerun.stderr
    assert not (out_dir / "panel_run_report.json").exists()
    assert_not_assemblable()

    # Refusal at the earlier usage check: the same file given for two seats.
    valid_run()
    rerun = run_panel_cli(
        materials, out_dir, native_vote_args([files[0], files[1], files[0]])
    )
    assert rerun.returncode == 1
    assert "every seat needs its own" in rerun.stderr
    assert not (out_dir / "panel_run_report.json").exists()
    assert_not_assemblable()


def test_thin_roster_with_unavailable_native_family_cannot_run(tmp_path):
    # A thin roster whose only native family is itself declared unavailable
    # has nothing to degrade to; the run stops loudly.
    materials, _ = build_materials(tmp_path)
    roster = write_roster(
        tmp_path,
        {
            "version": 1,
            "families": {
                "claude": {
                    "runner": "native",
                    "available": False,
                    "notes": "host offline for maintenance",
                },
            },
            "policy": {
                "cross_family_minimum": 3,
                "when_below_minimum": "native_subagents",
            },
        },
    )
    files = write_native_votes(tmp_path, ["a", "a", "a"], materials)
    result = run_panel_cli(
        materials, tmp_path / "panel", native_vote_args(files), roster=roster
    )
    assert result.returncode == 1
    assert "unavailable" in result.stderr
    assert "cannot run" in result.stderr


def test_families_subset_never_degrades_a_capable_roster(tmp_path):
    # The degradation decision is over the whole roster: requesting two
    # families of a roster that can field the floor runs a cross-family
    # panel that fails the vote floor (exit 2), it does not produce a
    # single-family native panel.
    materials, _ = build_materials(tmp_path)
    roster = write_roster(tmp_path)
    stub_path = tmp_path / "stub_judge.py"
    stub_path.write_text(STUB_SOURCE, encoding="utf-8")
    out_dir = tmp_path / "panel"
    result = run_panel_cli(
        materials,
        out_dir,
        [
            "--families", "gpt,glm",
            "--runner", "gpt=" + runner_arg(stub_path, "a"),
            "--runner", "glm=" + runner_arg(stub_path, "b"),
        ],
        roster=roster,
    )
    assert result.returncode == 2
    assert "match is terminated" in result.stderr
    report = json.loads((out_dir / "panel_run_report.json").read_text(encoding="utf-8"))
    assert report["independence"] == "cross_family"
    assert report["panel_valid"] is False


def test_cross_family_panel_takes_exactly_one_native_vote(tmp_path):
    materials, _ = build_materials(tmp_path)
    roster = write_roster(tmp_path)
    files = write_native_votes(tmp_path, ["a", "a"], materials)
    # Hermetic cross-family path: fake CLI executables keep the roster's
    # CLI families usable whatever the host has installed, so this test
    # reaches the one-native-vote check instead of degrading.
    result = run_panel_cli(
        materials, tmp_path / "panel", native_vote_args(files), roster=roster,
        env_extra=fake_cli_path_env(tmp_path),
    )
    assert result.returncode == 1
    assert "seats one native vote" in result.stderr


def test_native_vote_conflicts_with_native_runner_override(tmp_path):
    # Wiring the native seat to BOTH an injected reply file and a --runner
    # override is ambiguous; the run refuses instead of silently preferring
    # one of them.
    materials, _ = build_materials(tmp_path)
    roster = write_roster(tmp_path)
    stub_path = tmp_path / "stub_judge.py"
    stub_path.write_text(STUB_SOURCE, encoding="utf-8")
    files = write_native_votes(tmp_path, ["a"], materials)
    # Hermetic cross-family path (see test_cross_family_panel_takes_exactly_one_native_vote).
    result = run_panel_cli(
        materials,
        tmp_path / "panel",
        ["--runner", "claude=" + runner_arg(stub_path, "a")] + native_vote_args(files),
        roster=roster,
        env_extra=fake_cli_path_env(tmp_path),
    )
    assert result.returncode == 1
    assert "give one or the other" in result.stderr


def test_roster_minimum_above_three_is_enforced_at_collection(tmp_path):
    # A roster demanding four families makes four the panel floor: with one
    # runner replying garbage only three votes arrive and the panel is
    # invalid, even though three would satisfy the protocol minimum.
    materials, _ = build_materials(tmp_path)
    roster_obj = make_roster()
    roster_obj["policy"]["cross_family_minimum"] = 4
    roster = write_roster(tmp_path, roster_obj)
    stub_path = tmp_path / "stub_judge.py"
    stub_path.write_text(STUB_SOURCE, encoding="utf-8")
    out_dir = tmp_path / "panel"
    result = run_panel_cli(
        materials,
        out_dir,
        [
            "--runner", "claude=" + runner_arg(stub_path, "a"),
            "--runner", "gpt=" + runner_arg(stub_path, "a"),
            "--runner", "glm=" + runner_arg(stub_path, "b"),
            "--runner", "kimi=" + runner_arg(stub_path, "garbage"),
        ],
        roster=roster,
    )
    assert result.returncode == 2
    assert "minimum 4" in result.stderr
    report = json.loads((out_dir / "panel_run_report.json").read_text(encoding="utf-8"))
    assert report["min_families"] == 4
    assert report["panel_valid"] is False


def test_roster_collision_is_refused_at_parse_time_without_any_runner_override(tmp_path):
    # No --runner override anywhere: every seat resolves purely from the
    # roster. The roster quietly points "glm" at the exact same (runner,
    # model) pair as "gpt" -- three labels that look like three families but
    # two of them are one physical backend. parse_roster's own (runner,
    # model)-pair uniqueness check refuses this at parse time, before a
    # panel even starts (an earlier, clearer stage than the runtime
    # independence guard the pre-parse-time-check version of this test
    # exercised; see test_check_runner_independence_catches_roster_only_collision
    # for the runtime primitive's own unit coverage).
    materials, _ = build_materials(tmp_path)
    roster_obj = make_roster()
    roster_obj["families"]["glm"] = dict(roster_obj["families"]["gpt"])
    roster = write_roster(tmp_path, roster_obj)
    out_dir = tmp_path / "panel"
    result = run_panel_cli(
        materials,
        out_dir,
        [],
        allow_shared_runners=False,
        roster=roster,
    )
    assert result.returncode == 1
    assert "identical (runner, model) pair" in result.stderr
    assert "gpt" in result.stderr and "glm" in result.stderr
    assert not (out_dir / "votes").exists()


def test_resolve_execution_signature_keys_on_runner_and_model():
    roster = run_panel.parse_roster(ROSTER, "inline fixture")
    gpt_sig = run_panel.resolve_execution_signature("gpt", roster, {}, {})
    # codex is launcher-routed: the signature carries a constant "launcher"
    # discriminator plus the launcher backend tag, not the roster label and
    # not a resolved script path (review-swarm's deeper config resolution
    # is not replicated here).
    assert gpt_sig == ("roster", "launcher", "codex", "gpt-5.6-terra")
    # A --model-spec override changes the effective model, so the signature
    # must follow it, not the roster's declared default.
    spec_sig = run_panel.resolve_execution_signature(
        "gpt", roster, {}, {"gpt": "gpt-5.6-sol"}
    )
    assert spec_sig == ("roster", "launcher", "codex", "gpt-5.6-sol")
    # A --runner override takes the command-signature path regardless of
    # what the roster declares for that family.
    override_sig = run_panel.resolve_execution_signature(
        "gpt", roster, {"gpt": "python3 stub.py {prompt} {system}"}, {}
    )
    assert override_sig[0] == "runner_override"


def test_resolve_execution_signature_carries_the_env_resolved_direct_runner_path(tmp_path):
    # kimi/opencode/gemini are directly invoked scripts, redirectable via
    # IDEA_PAIRWISE_<FAMILY>_RUNNER; the signature must follow the actual
    # resolved path, not just the runner label, so two families whose env
    # vars happen to point at the same physical script collide even though
    # parse_roster's static check has no way to see an env var.
    roster = run_panel.parse_roster(ROSTER, "inline fixture")
    original = os.environ.get("IDEA_PAIRWISE_KIMI_RUNNER")
    try:
        # Isolate BOTH assertions from the invoking environment: the
        # default-path assertion would otherwise fail on a machine that
        # legitimately has IDEA_PAIRWISE_KIMI_RUNNER exported.
        os.environ.pop("IDEA_PAIRWISE_KIMI_RUNNER", None)
        default_sig = run_panel.resolve_execution_signature("kimi", roster, {}, {})
        # The default runner script exists in the repo, so its identity is
        # the file's (st_dev, st_ino) pair -- the physical file, not any of
        # its path spellings (see _script_identity).
        stat = os.stat(run_panel.DEFAULT_KIMI_RUNNER)
        assert default_sig == (
            "roster",
            "direct_runner",
            ("inode", stat.st_dev, stat.st_ino),
            "kimi-code/kimi-for-coding",
        )

        # A guaranteed-missing path under the test's own tmp_path: a fixed
        # literal like /tmp/redirected-runner.sh could actually exist on
        # some machine and flip this onto the inode branch.
        missing = tmp_path / "redirected-runner.sh"
        os.environ["IDEA_PAIRWISE_KIMI_RUNNER"] = str(missing)
        redirected_sig = run_panel.resolve_execution_signature("kimi", roster, {}, {})
        # A redirected path that names no file has no file identity; the
        # signature falls back to the REALPATH-canonicalized string, which
        # still folds symlink/relative/dotted spellings of one unbuilt path.
        assert redirected_sig == (
            "roster",
            "direct_runner",
            ("path", os.path.realpath(str(missing))),
            "kimi-code/kimi-for-coding",
        )
    finally:
        if original is None:
            os.environ.pop("IDEA_PAIRWISE_KIMI_RUNNER", None)
        else:
            os.environ["IDEA_PAIRWISE_KIMI_RUNNER"] = original


def test_check_runner_independence_catches_env_redirected_dedicated_runner_alias(tmp_path):
    # kimi and gemini are two DIFFERENT, individually-unique dedicated
    # runner labels (parse_roster's dedicated-runner rule cannot see this,
    # since each label appears exactly once) -- but if an operator
    # redirects both env vars at the literal same script AND both resolve
    # to the same model string, the two seats collide despite their
    # distinct roster labels, exactly as a roster (runner, model) collision
    # does. A shared script with a genuinely different model is still not
    # a collision (see test_check_runner_independence_same_runner_different_model_is_not_a_collision's
    # rationale) -- this test keeps the model identical to isolate the
    # env-redirection path specifically.
    roster_obj = make_roster()
    roster_obj["families"]["gemini"] = {
        "runner": "gemini",
        "models": {"default": roster_obj["families"]["kimi"]["models"]["default"]},
    }
    roster = run_panel.parse_roster(roster_obj, "inline fixture")
    shared_path = str(tmp_path / "shared_runner.sh")
    original_kimi = os.environ.get("IDEA_PAIRWISE_KIMI_RUNNER")
    original_gemini = os.environ.get("IDEA_PAIRWISE_GEMINI_RUNNER")
    try:
        os.environ["IDEA_PAIRWISE_KIMI_RUNNER"] = shared_path
        os.environ["IDEA_PAIRWISE_GEMINI_RUNNER"] = shared_path
        signatures = {
            family: run_panel.resolve_execution_signature(family, roster, {}, {})
            for family in ("kimi", "gemini")
        }
        with pytest.raises(run_panel.PanelError, match="same underlying command"):
            run_panel.check_runner_independence(signatures, allow_shared=False)
    finally:
        for name, original in (
            ("IDEA_PAIRWISE_KIMI_RUNNER", original_kimi),
            ("IDEA_PAIRWISE_GEMINI_RUNNER", original_gemini),
        ):
            if original is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = original


def _redirect_direct_runners(paths):
    """Context-manager-free helper: set the IDEA_PAIRWISE_*_RUNNER variables
    in `paths` (family runner label -> script path) and return a restore
    callable for the finally block."""
    originals = {}
    for name, value in paths.items():
        env_name = "IDEA_PAIRWISE_%s_RUNNER" % name.upper()
        originals[env_name] = os.environ.get(env_name)
        os.environ[env_name] = str(value)

    def restore():
        for env_name, original in originals.items():
            if original is None:
                os.environ.pop(env_name, None)
            else:
                os.environ[env_name] = original

    return restore


def test_check_runner_independence_catches_hardlink_alias_of_one_script(tmp_path):
    # A hardlink is a second NAME for the same physical script: realpath
    # does not fold it (each name is its own real path), but the two seats
    # execute the identical code. The signature must key on the file's
    # identity (st_dev, st_ino), so a hardlink alias collides exactly like
    # a symlink or a shared literal path.
    roster_obj = make_roster()
    roster_obj["families"]["gemini"] = {
        "runner": "gemini",
        "models": {"default": roster_obj["families"]["kimi"]["models"]["default"]},
    }
    roster = run_panel.parse_roster(roster_obj, "inline fixture")
    script = tmp_path / "runner_script.sh"
    script.write_text("#!/bin/sh\n", encoding="utf-8")
    alias = tmp_path / "runner_alias.sh"
    os.link(script, alias)
    restore = _redirect_direct_runners({"kimi": script, "gemini": alias})
    try:
        signatures = {
            family: run_panel.resolve_execution_signature(family, roster, {}, {})
            for family in ("kimi", "gemini")
        }
        with pytest.raises(run_panel.PanelError, match="same underlying command"):
            run_panel.check_runner_independence(signatures, allow_shared=False)
    finally:
        restore()


def test_check_runner_independence_catches_case_alias_on_case_insensitive_fs(tmp_path):
    # On a case-insensitive filesystem (the macOS default), two spellings of
    # one path name the same physical script while their realpaths differ as
    # strings. The (st_dev, st_ino) identity folds them. On a case-sensitive
    # filesystem the second spelling names no file at all, so there is
    # nothing to fold and this test does not apply.
    roster_obj = make_roster()
    roster_obj["families"]["gemini"] = {
        "runner": "gemini",
        "models": {"default": roster_obj["families"]["kimi"]["models"]["default"]},
    }
    roster = run_panel.parse_roster(roster_obj, "inline fixture")
    script = tmp_path / "runner_script.sh"
    script.write_text("#!/bin/sh\n", encoding="utf-8")
    case_alias = tmp_path / "RUNNER_SCRIPT.SH"
    if not case_alias.is_file():
        pytest.skip("case-sensitive filesystem: the case alias names no file")
    restore = _redirect_direct_runners({"kimi": script, "gemini": case_alias})
    try:
        signatures = {
            family: run_panel.resolve_execution_signature(family, roster, {}, {})
            for family in ("kimi", "gemini")
        }
        with pytest.raises(run_panel.PanelError, match="same underlying command"):
            run_panel.check_runner_independence(signatures, allow_shared=False)
    finally:
        restore()


def test_missing_direct_runner_scripts_fall_back_to_distinct_path_signatures(tmp_path):
    # When a redirected runner script does not exist (yet), there is no file
    # identity to key on; the signature falls back to the realpath STRING,
    # and two genuinely different nonexistent paths stay distinct.
    roster_obj = make_roster()
    roster_obj["families"]["gemini"] = {
        "runner": "gemini",
        "models": {"default": roster_obj["families"]["kimi"]["models"]["default"]},
    }
    roster = run_panel.parse_roster(roster_obj, "inline fixture")
    restore = _redirect_direct_runners(
        {"kimi": tmp_path / "unbuilt_a.sh", "gemini": tmp_path / "unbuilt_b.sh"}
    )
    try:
        signatures = {
            family: run_panel.resolve_execution_signature(family, roster, {}, {})
            for family in ("kimi", "gemini")
        }
        independent, shared = run_panel.check_runner_independence(
            signatures, allow_shared=False
        )
        assert independent is True
        assert shared == {}
    finally:
        restore()


def test_check_runner_independence_catches_roster_only_collision():
    signatures = {
        "gpt": ("roster", "codex", "gpt-5.6-terra"),
        "glm": ("roster", "codex", "gpt-5.6-terra"),
        "kimi": ("roster", "kimi", "kimi-code/kimi-for-coding"),
    }
    with pytest.raises(run_panel.PanelError, match="same underlying command"):
        run_panel.check_runner_independence(signatures, allow_shared=False)
    # The escape hatch still works, and still reports which families shared.
    independent, shared = run_panel.check_runner_independence(
        signatures, allow_shared=True
    )
    assert independent is False
    assert shared == {("roster", "codex", "gpt-5.6-terra"): ["glm", "gpt"]}


def test_check_runner_independence_same_runner_different_model_is_not_a_collision():
    # Same runner label, genuinely different pinned models: two families
    # legitimately sharing a CLI backend with different models are not
    # conflated. The signature is keyed on (runner, model), not runner
    # alone. opencode is used here deliberately: it is the one runner kind
    # parse_roster's dedicated-runner-uniqueness rule exempts as a
    # multi-provider gateway (see test_parse_roster_rejects_two_families_on_one_dedicated_runner);
    # any OTHER runner kind sharing a label across two families, even with
    # distinct models, is rejected before a roster with that shape can ever
    # reach this check.
    signatures = {
        "gpt": ("roster", "opencode", "gpt-5.6-terra"),
        "glm": ("roster", "opencode", "a-genuinely-different-model"),
        "kimi": ("roster", "kimi", "kimi-code/kimi-for-coding"),
    }
    independent, shared = run_panel.check_runner_independence(
        signatures, allow_shared=False
    )
    assert independent is True
    assert shared == {}


# ---------------------------------------------------------------------------
# Single-family assembly guards
# ---------------------------------------------------------------------------

def single_family_setup(tmp_path, votes, seats=None, families_present=None):
    commitment = commit_criteria.build_commitment(["tension resolution"])
    commitment_path = tmp_path / "commitment.json"
    commit_criteria.write_json_atomic(commitment_path, commitment)
    votes_dir = tmp_path / "votes"
    votes_dir.mkdir()
    votes_collected = {}
    for index, vote in enumerate(votes):
        seat = (seats or list(range(1, len(votes) + 1)))[index]
        record = {
            "reviewer_family": "claude",
            "model": "claude/host-subagent",
            "vote": vote,
            "anchored_arguments": [],
            "unanchored_arguments_discarded": 0,
            "commitment_hash": commitment["commitment_hash"],
            "collected_at": commit_criteria.utc_now_iso(),
            "seat": seat,
        }
        name = "vote_%d.json" % index
        commit_criteria.write_json_atomic(votes_dir / name, record)
        votes_collected["vote_%d" % index] = "votes/" + name
    commit_criteria.write_json_atomic(
        votes_dir.parent / "panel_run_report.json",
        {
            "independent_runners": False,
            "independence": "single_family",
            "families_present": families_present or ["claude"],
            "absent": [],
            "min_families": 3,
            "panel_valid": True,
            "votes_collected": votes_collected,
            # Placeholder: no caller of single_family_setup passes
            # materials_dir to assemble(), so the content-binding rebuild-
            # and-compare never runs; these only need to satisfy the
            # required-field shape check.
            "judge_prompt_sha256": "sha256:" + "0" * 64,
            "word_cap": run_panel.DEFAULT_WORD_CAP,
        },
    )
    campaign = tmp_path / "campaign"
    campaign.mkdir()
    return commitment_path, votes_dir, campaign


def add_vote_to_report(votes_dir, key, relpath):
    report_path = votes_dir.parent / "panel_run_report.json"
    report = json.loads(report_path.read_text(encoding="utf-8"))
    report["votes_collected"][key] = relpath
    commit_criteria.write_json_atomic(report_path, report)


def test_single_family_assembly_rejects_duplicate_seats(tmp_path):
    commitment_path, votes_dir, campaign = single_family_setup(
        tmp_path, ["a", "a", "b"], seats=[1, 2, 2]
    )
    with pytest.raises(assemble_match.MatchError, match="duplicate seat"):
        assemble_match.assemble(
            commitment_path, votes_dir, campaign, CAMPAIGN_ID, IDEA_A, IDEA_B
        )


def test_single_family_assembly_rejects_foreign_family_vote(tmp_path):
    commitment_path, votes_dir, campaign = single_family_setup(
        tmp_path, ["a", "a", "b"]
    )
    stray = json.loads(
        (sorted(votes_dir.glob("*.json"))[0]).read_text(encoding="utf-8")
    )
    stray["reviewer_family"] = "gpt"
    stray["seat"] = 9
    commit_criteria.write_json_atomic(votes_dir / "zz_stray.json", stray)
    add_vote_to_report(votes_dir, "zz_stray", "votes/zz_stray.json")
    with pytest.raises(assemble_match.MatchError, match="belongs to"):
        assemble_match.assemble(
            commitment_path, votes_dir, campaign, CAMPAIGN_ID, IDEA_A, IDEA_B
        )


def test_assembly_refuses_manifest_paths_outside_the_votes_directory(tmp_path):
    # A malformed report must not be able to import a vote file from outside
    # the panel: upward-climbing and absolute manifest paths are refused.
    commitment_path, votes_dir, campaign = single_family_setup(
        tmp_path, ["a", "a", "b"]
    )
    outside = tmp_path / "outside_vote.json"
    outside.write_text(
        (sorted(votes_dir.glob("*.json"))[0]).read_text(encoding="utf-8"),
        encoding="utf-8",
    )
    for bad in ("../outside_vote.json", str(outside)):
        add_vote_to_report(votes_dir, "smuggled", bad)
        with pytest.raises(assemble_match.MatchError, match="escapes the panel directory"):
            assemble_match.assemble(
                commitment_path, votes_dir, campaign, CAMPAIGN_ID, IDEA_A, IDEA_B
            )


def test_assembly_refuses_symlinked_vote_escaping_the_votes_directory(tmp_path):
    # A manifest path that LOOKS panel-relative but is a symlink resolving
    # outside the votes directory is refused too.
    commitment_path, votes_dir, campaign = single_family_setup(
        tmp_path, ["a", "a", "b"]
    )
    outside = tmp_path / "outside_vote.json"
    record = json.loads(
        (sorted(votes_dir.glob("*.json"))[0]).read_text(encoding="utf-8")
    )
    record["seat"] = 9
    commit_criteria.write_json_atomic(outside, record)
    (votes_dir / "vote_9.json").symlink_to(outside)
    add_vote_to_report(votes_dir, "vote_9", "votes/vote_9.json")
    with pytest.raises(assemble_match.MatchError, match="resolves outside the votes directory"):
        assemble_match.assemble(
            commitment_path, votes_dir, campaign, CAMPAIGN_ID, IDEA_A, IDEA_B
        )


def test_assembly_refuses_vote_file_not_named_by_report(tmp_path):
    # A stale seat from an earlier run sitting in the votes directory must
    # stop assembly, not silently join (or be silently ignored by) the panel.
    commitment_path, votes_dir, campaign = single_family_setup(
        tmp_path, ["a", "a", "b"]
    )
    stale = json.loads(
        (sorted(votes_dir.glob("*.json"))[0]).read_text(encoding="utf-8")
    )
    stale["seat"] = 9
    commit_criteria.write_json_atomic(votes_dir / "zz_stale.json", stale)
    with pytest.raises(assemble_match.MatchError, match="not named by the panel run report"):
        assemble_match.assemble(
            commitment_path, votes_dir, campaign, CAMPAIGN_ID, IDEA_A, IDEA_B
        )


def test_assembly_refuses_report_with_panel_valid_false(tmp_path):
    commitment_path, votes_dir, campaign = single_family_setup(
        tmp_path, ["a", "a", "b"]
    )
    report_path = votes_dir.parent / "panel_run_report.json"
    report = json.loads(report_path.read_text(encoding="utf-8"))
    report["panel_valid"] = False
    commit_criteria.write_json_atomic(report_path, report)
    with pytest.raises(assemble_match.MatchError, match="panel_valid"):
        assemble_match.assemble(
            commitment_path, votes_dir, campaign, CAMPAIGN_ID, IDEA_A, IDEA_B
        )


def test_assembly_enforces_the_report_min_families(tmp_path):
    # A run held to a roster floor of four cannot be assembled from three
    # votes, even though three satisfies the protocol minimum.
    commitment_path, votes_dir, campaign = single_family_setup(
        tmp_path, ["a", "a", "b"]
    )
    report_path = votes_dir.parent / "panel_run_report.json"
    report = json.loads(report_path.read_text(encoding="utf-8"))
    report["min_families"] = 4
    commit_criteria.write_json_atomic(report_path, report)
    with pytest.raises(assemble_match.MatchError, match="minimum 4"):
        assemble_match.assemble(
            commitment_path, votes_dir, campaign, CAMPAIGN_ID, IDEA_A, IDEA_B
        )


def test_assembly_refuses_single_family_report_claiming_independent_runners(tmp_path):
    commitment_path, votes_dir, campaign = single_family_setup(
        tmp_path, ["a", "a", "b"]
    )
    report_path = votes_dir.parent / "panel_run_report.json"
    report = json.loads(report_path.read_text(encoding="utf-8"))
    report["independent_runners"] = True
    commit_criteria.write_json_atomic(report_path, report)
    with pytest.raises(assemble_match.MatchError, match="never count as independent"):
        assemble_match.assemble(
            commitment_path, votes_dir, campaign, CAMPAIGN_ID, IDEA_A, IDEA_B
        )


def test_validator_rejects_single_family_artifact_claiming_independent_runners(tmp_path):
    commitment_path, votes_dir, campaign = single_family_setup(
        tmp_path, ["a", "a", "b"]
    )
    _, artifact, _, _ = assemble_match.assemble(
        commitment_path, votes_dir, campaign, CAMPAIGN_ID, IDEA_A, IDEA_B
    )
    assert assemble_match.validate_pairwise_match(artifact) == []
    dishonest = json.loads(json.dumps(artifact))
    dishonest["independent_runners"] = True
    problems = assemble_match.validate_pairwise_match(dishonest)
    assert any("never independent runners" in p for p in problems)


def test_single_family_assembly_requires_seat_numbers(tmp_path):
    commitment_path, votes_dir, campaign = single_family_setup(
        tmp_path, ["a", "a", "b"]
    )
    first = sorted(votes_dir.glob("*.json"))[0]
    record = json.loads(first.read_text(encoding="utf-8"))
    del record["seat"]
    commit_criteria.write_json_atomic(first, record)
    with pytest.raises(assemble_match.MatchError, match="seat"):
        assemble_match.assemble(
            commitment_path, votes_dir, campaign, CAMPAIGN_ID, IDEA_A, IDEA_B
        )
