export const FINAL_CONCLUSIONS_HELP = `nullius final-conclusions --run-id <id> [options]

Evaluate whether a completed run is ready for the higher-conclusion A5 boundary.

Options:
  --run-id <id>         Required run identifier whose canonical computation_result_v1 should be checked
  --claim <path>        Project-relative JSON file proposing one notebook statement for review
  --note "..."          Optional operator note recorded if an A5 approval request is created

Behavior:
  Requires an initialized external project root (\`nullius init\`).
  Reads the canonical \`artifacts/computation_result_v1.json\` and its typed verification refs.
  The consumer currently supports exactly one canonical subject, verdict, and coverage artifact.
  Without --claim, report outstanding requirements or the existing decision.
  Supply a unique notebook statement, scope, purpose, limitations, independence and requirements.
  Each requirement must name a registered result, quantity, layer, criterion, disputed dimensions
  and controls with observations in the matching checker's stdout or stderr.
  A5 retains the incomplete dependency/import closure as a limitation. A checker self-report
  alone cannot establish scientific validity. Inspect the packet before recording integrity checks.
  Only local human approval can grant A5. Use nullius reject <approval_id> to end a pending review.
  Failed, missing or changed evidence prevents approval. See docs/RUN_STORAGE.md for the claim format.

Output:
  JSON readiness or approval-request result is written to stdout.
`;

export const REPORT_VALIDATE_HELP = `nullius report-validate

Validate the single promoted main research report for an external project.

Behavior:
  Reads the main-report registry in project_index.md and fails closed when no
  current report is promoted, a checkpoint/status summary is structurally
  incomplete, a historical report no longer matches its registered SHA-256,
  the supersession chain or current pointer is stale, human-readable evidence
  is replaced by machine references, authoring instructions remain in the
  researcher-facing report, or same implementation plus same input is labeled
  independent. Environment differences do not make that replay independent.
  Report and registry structure counts only when it is visible Markdown;
  fenced code and ordinary HTML comments cannot supply markers, fields,
  validation records, current pointers, or registry rows. Required report
  fields must occur exactly once in their authoritative section.
  Use visible inline links for evidence. Every report must link back to
  the section containing the registry in the project root index. Keep
  every registration in one five-column table below the current pointer.
  The check is structural. A pass does not establish scientific sufficiency.

Output:
  main_research_report_v1 validation JSON is written to stdout.
`;
