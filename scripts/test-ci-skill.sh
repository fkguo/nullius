#!/usr/bin/env bash
set -euo pipefail

[[ $# -ge 1 && $1 =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] || exit 2
root="skills/$1"
test -f "$root/SKILL.md"

# Avoid repeating the Python suites already run by make test-skills and
# python-contracts-test. Keep non-Python tests for those same skills.
python_tests=true
if [[ ${2:-} == --supplement ]]; then
  case "$1" in
    paper-reviser|dsh-cli-runner|kimi-cli-runner|cursor-runner|literature-to-package|\
    idea-allocation|idea-pairwise-match|idea-posterior|idea-generation|\
    citation-triangulation|figure-hygiene|numerical-reliability-gate|research-team|research-writer|\
    research-harness|derivation-verify|review-swarm) python_tests=false ;;
  esac
fi

# Some skills have only guidance. Their contract, catalog and documentation
# checks run in the workflow even when there is no local test suite.
shopt -s nullglob
for dir in "$root/tests" "$root/scripts/tests"; do
  pytest_files=("$dir"/test_*.py "$dir"/*_test.py)
  if [[ $python_tests == true ]] && (( ${#pytest_files[@]} )); then
    PIP_NO_INDEX=1 UV_OFFLINE=1 UV_PYTHON_DOWNLOADS=never python -m pytest -q -rs "$dir"
  fi
  for test_file in "$dir"/test_*.mjs; do
    node "$test_file"
  done
done

if [[ $1 == julia-perf ]]; then
  julia --startup-file=no --project="$root/scripts" -e 'using Pkg; Pkg.instantiate()'
  julia --startup-file=no --project="$root/scripts" "$root/tests/runtests.jl"
elif [[ $1 == julia-debug ]]; then
  julia --startup-file=no "$root/tests/state.jl"
fi
