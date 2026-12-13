export const NULLIUS_PUBLIC_COMMAND_INVENTORY = [
  { command: 'init', usage: 'nullius init [options]' },
  { command: 'runtime', usage: 'nullius runtime path | nullius runtime mcp <server>' },
  { command: 'run', usage: 'nullius run --workflow-id <id> [options]' },
  { command: 'verify', usage: 'nullius verify --run-id <id> --status <passed|failed|blocked> --summary \"...\" --evidence-path <path> --checker-path <path> --checker-runtime <python3|node> --quantity-id <id> --layer-id <id> --reference-provenance-json <object> --disputed-dimension <name> --required-negative-control-id <id>' },
  { command: 'final-conclusions', usage: 'nullius final-conclusions --run-id <id> [--claim <path>] [--note "..."]' },
  { command: 'proposal-decision', usage: 'nullius proposal-decision --proposal-kind <repair|skill|optimize|innovate> --proposal-id <id> --decision <accepted_for_later|dismissed|already_captured> [--note "..."]' },
  { command: 'decision', usage: 'nullius decision record "<text>" [--by <who>] [--resolves <id>] [--relates <id>] | nullius decision pending "<text>" [--by <who>] [--relates <id>] | nullius decision list [--json] | nullius decision land [--json]' },
  { command: 'status', usage: 'nullius status [--json]' },
  { command: 'trace', usage: 'nullius trace stamp <run_dir> [--dep name=path] [--event-id <ulid>] [--actor <who>] | nullius trace retry <run_dir> [--reason \"...\"] [--record-only] [--event-id <ulid>] [--actor <who>] | nullius trace supersede <old_run_id> --by <new_run_id> --reason \"...\" [--scope <name>] [--event-id <ulid>] [--actor <who>] | nullius trace void <run_id> --reason \"...\" [--scope <name>] [--event-id <ulid>] [--actor <who>] | nullius trace reinstate <run_id> --reason \"...\" [--event-id <ulid>] [--actor <who>] | nullius trace backfill | nullius trace propose-chains | nullius trace confirm-chains [--actor <who>]' },
  { command: 'current', usage: 'nullius current [--json]' },
  { command: 'notebook', usage: 'nullius notebook check [--result <id>] [--structure-only] [--json] | nullius notebook review --model <spec> [--dependency <path>] [--evidence-manifest <path>] [--resume <run-id>] [--timeout-secs <n>] [--context-bytes <n>] [--context-tokens <n>] [--snapshot-bytes <n>] [--max-files <n>] [--max-batches <n>] [--json]' },
  { command: 'index', usage: 'nullius index sync [--json]' },
  { command: 'result', usage: 'nullius result set-current <result-id> --run <run_id> --artifact <path> [--description "..."] [--supersedes <result-id>] [--source <run-id>@<sha256>]' },
  { command: 'release', usage: 'nullius release <target-dir> [--commit <sha>] [--tag <name>] [--actor <who>] [--dry-run]' },
  { command: 'reject', usage: 'nullius reject <approval_id> [--note "..."]' },
  { command: 'approve', usage: 'nullius approve <approval_id> [--note "..."]' },
  { command: 'integrity-record', usage: 'nullius integrity-record --approval-id <id> --modes <M1[,M2,...]> --notes "<summary>" [--skip <Mx:reason>[,Mx:reason]...]' },
  { command: 'report-validate', usage: 'nullius report-validate' },
  { command: 'pause', usage: 'nullius pause [--note "..."]' },
  { command: 'abandon', usage: 'nullius abandon --run-id <run_id>' },
  { command: 'resume', usage: 'nullius resume [--note "..."] [--force]' },
  { command: 'export', usage: 'nullius export [options]' },
  { command: 'workflow-plan', usage: 'nullius workflow-plan --recipe <recipe_id> [options]' },
  { command: 'graph', usage: 'nullius graph --kind <claims|progress|literature|roadmap> [--claims <path> --edges <path> | --plan <path> | --input <path> | --spec <path>] [--out-dir <dir>] [--format dot|png|svg] [--rank-dir LR|TB] [--legend auto|embedded|none] [--no-color] [--json]' },
] as const;

export type NulliusPublicCommand =
  (typeof NULLIUS_PUBLIC_COMMAND_INVENTORY)[number]['command'];

export const NULLIUS_PUBLIC_COMMANDS: readonly NulliusPublicCommand[] =
  NULLIUS_PUBLIC_COMMAND_INVENTORY.map(entry => entry.command);

const NULLIUS_PUBLIC_COMMAND_SET = new Set<string>(NULLIUS_PUBLIC_COMMANDS);

export function isNulliusPublicCommand(command: string): command is NulliusPublicCommand {
  return NULLIUS_PUBLIC_COMMAND_SET.has(command);
}
