/* AUTO-GENERATED — DO NOT EDIT. Source: meta/schemas/ */
/**
 * Proposal for a reusable skill, with origin, evidence references, and an explicit review decision. Repeated execution events alone do not establish that a research method generalizes.
 */
export interface SkillProposalV2 {
  /**
   * Unique proposal identifier (ID-01 compliant)
   */
  proposal_id: string;
  /**
   * Whether this proposes a new skill or extends an existing one
   */
  proposal_type: "new_skill" | "scope_extension";
  /**
   * How this proposal was generated. 'agent_trace' = auto-detected by EVO-12a
   */
  origin: "manual" | "agent_trace";
  /**
   * Proposed skill name (kebab-case)
   */
  name: string;
  /**
   * Human-readable description of what the skill does
   */
  description: string;
  trigger: SkillTrigger;
  action: SkillAction;
  /**
   * Supporting references. An agent trace requires at least three references, which may include a manifest and receipts from two distinct executions. Count observations separately.
   *
   * @minItems 1
   */
  evidence_traces: [EvidenceTrace, ...EvidenceTrace[]];
  /**
   * Optional externally supplied assessment retained for historical readability. The runtime must not infer this value from execution counts.
   */
  generalization_confidence?: number;
  /**
   * Required approval gate level. A0=auto, A1=light review, A2=full human review
   */
  gate_level: "A0" | "A1" | "A2";
  /**
   * Current proposal status
   */
  status: "pending_review" | "approved" | "rejected" | "installed" | "retired";
  /**
   * For scope_extension: the existing skill being extended. Must be non-null for scope_extension proposals (enforced via allOf discriminator).
   */
  existing_skill_id?: string | null;
  /**
   * For scope_extension: the existing skill's current scope (from EVO-12 SkillScope). Required for scope_extension proposals.
   */
  existing_scope?: {
    [k: string]: unknown;
  };
  /**
   * For scope_extension: the proposed merged scope after extension. Required for scope_extension proposals.
   */
  proposed_scope?: {
    [k: string]: unknown;
  };
  /**
   * For scope_extension: pattern occurrences not covered by the existing skill's scope.
   *
   * @minItems 1
   */
  new_cases?: [EvidenceTrace, ...EvidenceTrace[]];
  coverage_delta?: CoverageDelta;
  pattern_fingerprint?: PatternFingerprint;
  /**
   * Notes from human reviewer
   */
  reviewer_notes?: string | null;
  created_at: string;
  reviewed_at?: string | null;
}
/**
 * This interface was referenced by `SkillProposalV2`'s JSON-Schema
 * via the `definition` "SkillTrigger".
 */
export interface SkillTrigger {
  /**
   * Human-readable trigger description
   */
  description: string;
  /**
   * What kind of repeatable pattern triggered this proposal.
   */
  pattern_kind?:
    | "fix_pattern"
    | "methodology_pattern"
    | "package_usage_pattern";
  /**
   * File extensions this skill applies to
   */
  file_types?: string[];
  /**
   * Tools that repeatedly appear in the triggering pattern.
   */
  tool_names?: string[];
  /**
   * Scientific or runtime packages that repeatedly appear in the triggering pattern.
   */
  package_names?: string[];
  /**
   * Normalized workflow or package signature for recurring process patterns.
   */
  workflow_signature?: string;
  /**
   * Signal pattern that activates this skill
   */
  signal_pattern?: string;
}
/**
 * This interface was referenced by `SkillProposalV2`'s JSON-Schema
 * via the `definition` "SkillAction".
 */
export interface SkillAction {
  /**
   * Edit pattern class
   */
  type:
    | "replace_regex"
    | "insert_guard"
    | "wrap_block"
    | "reorder_lines"
    | "add_annotation"
    | "remove_pattern"
    | "restructure"
    | "workflow_recipe"
    | "tool_sequence"
    | "package_playbook";
  /**
   * Generalized rule definition
   */
  rule: string;
}
/**
 * This interface was referenced by `SkillProposalV2`'s JSON-Schema
 * via the `definition` "EvidenceTrace".
 */
export interface EvidenceTrace {
  trace_id: string;
  run_id: string;
  file_path: string;
  timestamp: string;
  /**
   * H-18 ArtifactRef URI to the specific trace event content
   */
  artifact_uri?: string | null;
}
/**
 * This interface was referenced by `SkillProposalV2`'s JSON-Schema
 * via the `definition` "CoverageDelta".
 */
export interface CoverageDelta {
  /**
   * Current coverage description
   */
  before: string;
  /**
   * Proposed coverage description
   */
  after: string;
}
/**
 * This interface was referenced by `SkillProposalV2`'s JSON-Schema
 * via the `definition` "PatternFingerprint".
 */
export interface PatternFingerprint {
  /**
   * File extension pattern applies to
   */
  file_type: string;
  /**
   * Classified edit pattern type
   */
  edit_pattern:
    | "replace_regex"
    | "insert_guard"
    | "wrap_block"
    | "reorder_lines"
    | "add_annotation"
    | "remove_pattern"
    | "restructure";
  /**
   * Contextual signal triggering the edit
   */
  context: string;
  /**
   * FNV-1a hash of (file_type|edit_pattern|context)
   */
  fingerprint_key: string;
}
