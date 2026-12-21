# derivation-verify — tests

## Offline acceptance

```bash
python3 -m pytest skills/derivation-verify/tests -q
node --test skills/derivation-verify/tests/test_native_workflow_transport.mjs
```

Install SymPy for the algebra checks. These tests use injected hosts and
local synthetic clients. No live model call is needed. The native protocol
test provides a prompt-only callback and also tests a host without that
capability. A host offering only a generic agent returns unavailable.

[`test_blind_runner.py`](test_blind_runner.py) exercises authorization,
non-browsing delivery and exact family attribution. Its integration case uses
the real review-swarm launcher and a sibling CLI runner with a synthetic
client. It mutates original questions, requests, responses and captures
to check that the matrix withdraws credit for every affected claim. The
Native test covers mutations of host objects during the same run.
[`test_verified_inputs.py`](test_verified_inputs.py) supplies a
minimal example of the [verified inputs contract](../references/contract.md#verified-inputs)
and checks evidence drift, exclusions, invalid controls, copies of examiner
evidence, selective disclosure, contradictory reviews and assessment coverage.

[`smoke_args.json`](smoke_args.json) contains two neutral claims for a
separately authorized live check. Use the [CLI invocation](../SKILL.md#the-blind-derivation-contract-and-execution)
with this file, approved available families and a durable output outside
the checkout. Inspect each original request, its assessment and confirmation
counts. A completed command alone cannot establish scientific acceptance.

Derivation comparator requests preserve every original lane and use `--context-bytes` and `--context-tokens` in the Python CLI, or `context_bytes` and `context_tokens` in Native args. The default token window is 200000 with separate protocol/output reserves. Python CLI comparisons require the current successful capture observation, exact request/report/cwd, and observed usage or a conservative bound; detected compaction refuses. Native and injected host protocols enforce conservative complete-input/output bounds and explicitly report provider token usage, authenticated CLI capture and compaction witnesses unavailable. A configured window is not provider capability introspection.

[`test_comparator_read_coverage.py`](test_comparator_read_coverage.py) holds the read-coverage witnesses: material above the conservative byte budget travels inline and counts only on observed token usage within the window with no compaction; only material beyond four bytes per token of the window is read from frozen files; lanes that fit one request together are compared in that request as before; otherwise each lane is assessed in its own request and counts only with span-backed support for its stated answer; a lane larger than one request is frozen to part files and counts only when the comparator's own capture (written through the actual runtime capture observation) returns every byte of every part with exactly the frozen text. Mutations of that capture (one read dropped, one returned line altered, lines returned under shifted numbers, a tool outside the read-only set, a context edit, a verdict before the last read, frozen bytes changed) are refused as content not completely read. Its long lanes reuse the real-stream-shaped live capture of `test_full_derivation_transport.py` with a long tool output.
