import type { PythonEnvironmentPreview, PythonEnvironmentRow, PythonEnvironmentState } from '../pages/PythonEnvironments'
import type { Theme } from './store'

export type Key = [pid: number, created: number]
export type Workspace = 'cleanup' | 'large' | 'duplicates' | 'matrix'
export type Page<T> = {rows: T[]; total: number}
type Pagination = {offset?: number; limit?: number; query?: string}
export type ProcessRow = {id: string; key: Key; name: string; rss: number | null; depth: number; has_children: boolean; ancestor_keys?: Key[]}
export type Point = [number, number | null]
export type Fields = Record<string, string | number | boolean | null>
export type QueueDepth = {basis:'D'|'I'|'Q'; window_seconds:number; avg_qd:number; max_qd:number; matched:number;
  late_events:number; unmatched_starts:number; unmatched_completions:number;
  windows:{seconds:number; avg_qd:number; max_qd:number}[]}
type TraceDistribution = {reads:number; writes:number; sizes:number[];
  lba:{seconds:number; device:string; sector:string; read:boolean}[]}
export type TraceFeatures = TraceDistribution & {queue_depth?:Record<string,QueueDepth>; device_features?:Record<string,TraceDistribution>}
export type BlockState = {
  features?:TraceFeatures|null; active:boolean; stopping:boolean; partial:boolean; status:string; count:number;
  devices:Record<string,number>; attributed_threads?:number; capture_devices?:string[]; path?:string|null; whole_device?:boolean
}
export type FioProfile = {
  device:string; requests:number; read_percent:number; rwmixread:number;
  rw:'randrw'|'randread'|'randwrite'; sequential_percent:number|null;
  percentage_random:number; compared_pairs:number; late_requests:number;
  block_sizes:{bytes:number;requests:number}[]; fio_block_sizes:{bytes:number;percent:number}[];
  avg_iodepth:number|null; depth_basis:'D'|'I'|'Q'|null; iodepth:number;
  size_bytes:number; runtime_seconds:number;
}
export type CaptureDevice = {
  path:string; label:string; suggested:boolean; size?:string; roles?:('system'|'swap'|'readonly')[]
}
export type LongTraceOptions = {
  stop_on_close: boolean; stop_on_target_exit: boolean; min_free_bytes?: number;
  buffer_kib?: number; buffer_count?: number;
}
export type LongTracePhase = 'starting'|'running'|'stopping'|'stopped'|'failed'
export type LongTraceSample = {elapsed_seconds:number; read_bytes:number; write_bytes:number; read_count:number; write_count:number}
export type LongTraceSession = {
  id:string; pid:number|null; created:number|null; devices:string[]; directory:string; options:LongTraceOptions;
  status:LongTracePhase; started_at:number|null; ended_at:number|null; reason:string|null;
  bytes_written:number; read_count?:number; write_count?:number; read_bytes:number; write_bytes:number; dropped:number|null;
  features?:TraceFeatures|null; raw_path:string; target_alive:boolean|null; free_bytes:number|null; samples:LongTraceSample[];
  export:{status:'idle'|'running'|'done'|'failed'; processed_bytes:number; total_bytes:number; rows:number; path:string|null; paths:string[]; error:string|null};
  error:string|null;
}
export type LongTraceState = {sessions:LongTraceSession[]; unreadable_sessions?:number; unreadable_files?:string[]}
export type ProcessLimits = {
  cpu_cores?: number | null; cpu_weight?: number | null; memory_high?: number | null; memory_max?: number | null;
  memory_bytes?: number | null; hard_memory?: boolean; device?: string | null; read_bps?: number | null; write_bps?: number | null;
}
// Only the desktop service can bind a recommendation to a local process identity.
export type AiAction = {kind:'limit'|'save_rule'; key:Key; limits:Pick<ProcessLimits,'memory_high'>} | {kind:'low_priority'; key:Key}
export type AiDiagnosis = {
  status:'stable'|'observe'|'risk'|'high_risk'|'insufficient'; label?:string; summary:string; behavior:string; findings:string[]
  prediction?:{trend:'stable'|'rising'|'falling'|'fluctuating'|'unknown'; confidence:'low'|'medium'|'high'; description:string}
  recommendations:{action:'observe'|'set_limit'|'save_rule'|'low_priority'|'reveal'|'exclude'; priority:'primary'|'secondary'; reason:string}[]
}
export type AiSample = {
  metrics:Record<string,number|null>; trends:Record<string,Point[]>; captured_at?:number
  window_seconds:number; sample_count:number; system_pressure?:PressureSample|null; cgroup_v2?:string|null
}
export type AiFileSample = {
  kind:'file'|'group'; name:string; category:string; risk:string; rule_reason:string; read_only:boolean
  scan_complete:boolean; keep_one_copy:boolean; file_count:number; total_bytes:number
  examples:{path:string;bytes:number;modified_ns?:number}[]
}
export type LimitRuleMatch = {
  id: string; name: string; dimension: 'exe' | 'name' | 'cmdline'; updated_at: number;
}
export type LimitRule = LimitRuleMatch & {value: string; limits: ProcessLimits}
export type LimitRuleDraft = Omit<LimitRule, 'id' | 'updated_at'> & {id?: string}

export type Selected = {
  key: Key; name: string; rss: number | null; details?: Fields | null;
  report?: {metrics: Record<string, number | null>; curves: Record<string, Point[]>; seconds?:number; samples?:number;
    threads: Fields[]; open_files: Fields[]; mappings: Fields[]; errors?:string[]; findings?: Fields[]} | null;
  trace?: {active: boolean; status?: string; permission_denied?: boolean; events: Fields[]}; block_trace?: BlockState | null; message?: string
}
export type FileState = {generation: number; busy: boolean; roots: string[]; status: string; errors: string[]; metrics?: {files:number; bytes:number; completed:boolean; targets:number}; progress?: {done:number; total:number; stage:string; skipped?:number}; duplicates: {busy: boolean; job: number; complete: boolean; message?: string; done?:number; total?:number; stage?:string}}
export type FileRow = {id: string; name: string; path: string; bytes: number; risk: string; readonly: boolean; reason: string; group: string; category?:string}
export type Group = {id: string; name: string; count: number; bytes: number; risk: string; reason: string; category?: string; recommended?: boolean; keep_one: boolean; keep_suggestions?: {oldest:string; newest:string; shallowest:string}}
export type ReclaimEstimate = {
  allocated_bytes:number; possible_reclaim_bytes:number; remaining_links_bytes:number
  uncertain_bytes:number; unverified_paths:number; truncated:boolean
}
export type Preview = {token: string; count: number; bytes: number; medium: boolean; files: {path: string; bytes: number}[]; notes: {name: string; risk: string; reason: string}[]; space_estimate?:ReclaimEstimate}
export type Receipt = {timestamp: number; success: number; skipped: number; failed: number; message: string; bytes: number; results: {path: string; state: string; message: string}[]}
export type VaultItem = {id: string; original: string; bytes: number; status: string; source: string}
export type QuotaWriter = {key: Key; name: string; path_count: number; last_write_at: number}
export type GrowthEvent = {
  id:string; root_id:string; path:string; started_at:number; ended_at:number; duration_seconds:number; growth_bytes:number;
  files:{path:string; size_bytes:number; growth_bytes:number; change:'new'|'expanded'; can_recycle:boolean}[];
  suspects:{key:Key; name:string; write_bytes:number|null; path_count:number; evidence:'trace'|'io'}[];
}
export type Root = {complete?:boolean; monitoring?:boolean; busy?:boolean; errors?:string[]; checked_at?:number|null; id: string; path: string; generation: number; status: string; bytes: number | null; limit_bytes: number; over_bytes: number; top_writers: QuotaWriter[]}
export type VaultPreview = {token: string; files: {path: string; bytes: number}[]; notes?: {name:string; risk:string; reason:string}[]}
export type AppRow = {id: string; name: string; publisher: string; version: string; source: string; path: string}
export type DependencyRow = {essential?:boolean; framework?:boolean; system?:boolean; id: string; name: string; source: string; config_only: boolean; orphan: boolean; keep: boolean; present?: boolean; uninstall_available?: boolean; version?: string; path?: string}
export type Dependency = DependencyRow & {dependencies: DependencyRow[]; reverse_dependencies: DependencyRow[]; dependency_status: string; is_dependency?: boolean}
export type MatrixNode = {id:string; name:string; bytes:number; count:number; directory:boolean; relative:string;
  modified_ns:number|null; share:number; path:string|null}
export type MatrixView = {relative:string; generation:number; breadcrumbs:{relative:string; name:string}[]; nodes:MatrixNode[]}
export type MatrixTarget = {scope:string; relative:string; generation:number; id:string}
export type ResidueConfidence = 'high' | 'medium' | 'low'
type ResiduePath = {path: string; owner?: string; evidence?: string; confidence: ResidueConfidence}
export type Residues = {token: string; complete: boolean; review_only?: ResiduePath[]; notes: string[];
  items: (ResiduePath & {id: string; bytes: number})[]}
export type Plan = {token: string; source?: string; registered_files?: {package:string; path:string; kind:string}[]; file_list_complete?: boolean; notes?: string[]; changes?: string[]; affected?: DependencyRow[]; message?: string; permission?: string}
export type Boot = {theme: Theme; model: string; models: string[]; has_key: boolean; settings_error: string; long_trace_min_free_mib: number; platform: string; home: string; app_sources: string[]}
export type PressureSample = {
  memory: {some:number; full:number} | null;
  io: {some:number; full:number} | null;
  swap: {total_bytes:number; used_bytes:number} | null;
  zram: {devices:number; capacity_bytes:number; logical_bytes:number; memory_bytes:number} | null;
}
export type PressureGuardConfig = {
  enabled:boolean; mode?:'shadow'|'live'; threshold:number; low_priority:string[]; allowlist:string[];
}
export type PressureProtection = {
  key:Key; name:string; kind:'temporary'|'managed'; high_bytes:number; timestamp:number; mode?:'shadow'|'live';
}
export type GuardPsi = {some:{avg10:number; total_us:number}; full:{avg10:number; total_us:number}}
type GuardCounters = {high:number; max:number; oom:number}
type GuardGroupSample = {events:GuardCounters|null; psi:GuardPsi|null}
export type GuardEffect = {
  id:number; key:Key; name:string; group:string; before_high:string; high_bytes:number; trigger_some:number;
  started_at:number; restored_at:number|null; restore_reason:string|null; restored_high:string|null; first_high_at:number|null;
  system_start:GuardPsi|null; system_latest:GuardPsi|null; group_start:GuardGroupSample; group_latest:GuardGroupSample;
  events_delta:GuardCounters|null;
}
export type GuardPhase = 'baseline'|'enabled'
type ForegroundGroup = {key:Key; path:string}
export type StallMetrics = {some_avg10:number; full_avg10:number; some_stall_us:number; full_stall_us:number}
type GuardWindow = {
  started_at:number; duration_seconds:number; foreground:ForegroundGroup|null;
  system:StallMetrics; foreground_psi:StallMetrics|null; guard_high:number|null;
}
export type GuardDiagnostics = {
  active:GuardEffect|null; history:GuardEffect[];
  experiment:{
    seconds:number; recording:{phase:GuardPhase; started_at:number; foreground:ForegroundGroup|null}|null;
    baseline:GuardWindow|null; enabled:GuardWindow|null;
    comparison:{system:StallMetrics; foreground:StallMetrics|null}|null; error:string;
  };
}
export type PressureGuardState = {
  config:PressureGuardConfig; active:PressureProtection|null; paused:boolean; message:string;
  shadow_active?:PressureProtection|null;
  samples?:[number, number|null][];
  events:(PressureProtection & {action:'apply'|'restore'; reason:string; threshold?:number; trigger_some?:number; duration_seconds?:number})[];
  diagnostics?:GuardDiagnostics;
}
export type DemoState = {running:boolean; path:string; log_bytes:number|null}
export type DesktopState = {
  memory: {updated?:number|null; selected: Selected | null; total: number; available: number; percent: number | null; process_count: number; pressure: PressureSample | null};
  python_environments: PythonEnvironmentState;
  long_trace: LongTraceState;
  files: {workspaces: Record<Workspace, FileState>};
  apps: {skipped?:number; errors?:string[]; generation: number; busy: boolean; stage: string; error?: string};
  dependencies: {generation: number; busy: boolean; stage?: string; error?: string; errors?: string[]; result?: {residues?: Residues}};
  directories: {errors?:string[]; generation: number; roots: Root[]; vault: VaultItem[]; growth_latest: string | null};
  control: {capabilities: {available?: boolean; cpu?: boolean; memory?: boolean; io?: boolean; scope?: string; reason?: string; devices?: {id: string; label: string}[]}; managed: {key: Key; active: boolean; native?:{group?:string;scope?:string}|null; limits?:ProcessLimits; error?:string; rule?: LimitRuleMatch | null}[]; pressure_guard:PressureGuardState|null};
  ai: {busy:boolean; mode?:AiRequest['mode']; request?:number; text?:string; error?:string; target?:string; actions?:AiAction[]; diagnosis?:AiDiagnosis};
  demo: DemoState;
}
type WorkspaceCall = {workspace: Workspace}
type Scoped = WorkspaceCall & {tool?: Workspace; scope?: string}
export type FileAi = Scoped & {generation?:number} & ({id:string} | {group:string})
export type FileOperation = {workspace:Workspace; tool:Workspace; generation:number; scope?:string; id:string; confirmed:true}
export type AiRequest = {mode:'analyze'|'predict'; key?:Key} | {mode:'cleanup'; file:FileAi} | {mode:'process'; key:Key}
type FileSelection = {groups?: string[]; recommended?: boolean; keep?: 'oldest'|'newest'|'shallowest'; scope?: string; query?: string; minimum?: number}
export type UnlinkedSnapshot = {
  scanned:number; skipped:number; limited:boolean; allocated:number
  files:{id:string; path:string; allocated:number; logical:number
    holders:{pid:number; created:number|null; name:string; fds:number}[]}[]
}
type ReplayWriter = {pid:number; created:number; name:string; bytes:number}
export type ReplayFrame = {timestamp:number; memory:number|null; io:number|null; writers:ReplayWriter[]}
type ReplayGrowth = {id:string; path:string; growth_bytes:number;
  suspects:{key:[number,number]; name:string; evidence:'trace'|'io'; path_count:number; write_bytes:number|null}[]}
export type ReplayIncident = {id:string; kind:'memory'|'directory'; timestamp:number; growth:ReplayGrowth|null; pending:boolean; samples:ReplayFrame[]}
export type ReplaySnapshot = {supported:boolean; events:ReplayIncident[]}
export type Calls = {
  incident_replay: [undefined, ReplaySnapshot];
  unlinked_files: [undefined, UnlinkedSnapshot];
  bootstrap: [undefined, Boot]; state: [undefined, DesktopState];
  state_sync: [{revision?:number}, {revision:number; state?:DesktopState}];
  system_tools: [undefined, Partial<Record<'blktrace'|'filefrag'|'perf'|'fio'|'python3-apt', 'ready'|'missing'|'unusable'>>];
  python_env_start: [{roots?: string[]}, PythonEnvironmentState];
  python_env_cancel: [undefined, PythonEnvironmentState];
  python_env_rows: [Pagination & {kind?: string; sort?: string; descending?: boolean}, Page<PythonEnvironmentRow>];
  python_env_preview: [{id: string}, PythonEnvironmentPreview];
  python_env_recycle: [{token: string; confirmed: true}, {path: string}];
  process_icons: [{keys: Key[]}, {icons: Record<string, string>; pending: boolean}];
  process_rows: [Pagination & {tree?: boolean; expand_tree?: boolean; tree_exceptions?: Key[]; sort?: string; key?: Key}, Page<ProcessRow>];
  process_select: [{key: Key; switch_from?: Key}, Pick<Selected,'key'|'name'>];
  process_command_line: [{key: Key}, string|null];
  process_stop: [{key: Key; confirmed: true}, {message: string; exited: boolean}];
  process_trace: [{key: Key; enabled: boolean}, unknown];
  process_limit_apply: [ProcessLimits & {key: Key; confirmed: true}, DesktopState['control']];
  pressure_guard_save: [PressureGuardConfig, PressureGuardConfig];
  pressure_guard_restore: [undefined, null];
  pressure_diagnostics: [undefined, GuardDiagnostics|null];
  pressure_experiment_start: [{phase:GuardPhase; foreground?:Key}, GuardDiagnostics];
  pressure_experiment_cancel: [undefined, GuardDiagnostics];
  process_limit_rules: [undefined, LimitRule[]];
  process_limit_rule_save: [LimitRuleDraft, LimitRule];
  process_limit_rule_delete: [{id: string}, null];
  process_limit_clear: [{key: Key; confirmed: true}, DesktopState['control']];
  long_trace_devices: [{key?:Key}, CaptureDevice[]];
  long_trace_output: [{devices:string[]}, {directory:string; alternate:string|null}];
  long_trace_start: [{pid:number|null; created?:number|null; devices:string[]; directory:string; options:LongTraceOptions}, LongTraceState];
  long_trace_stop: [{id:string}, LongTraceState];
  long_trace_convert: [{id:string}, LongTraceState];
  long_trace_fio_profile: [{id:string; device:string}, FioProfile];
  long_trace_fio_text: [{id:string; device:string; directory:string}, string];
  long_trace_open: [{id:string; kind:'raw'|'mqsim'}, {path:string}];
  block_trace: [{key: Key; enabled: boolean; path?: string; whole_device?: boolean; pid_devices?: boolean; device_paths?: string[]}, BlockState | null];
  scan: [{workspace: Workspace; roots: string[]; kind: 'folder'; minimum?: number}, FileState];
  scan_cancel: [WorkspaceCall, unknown];
  file_groups: [Scoped & {query?: string; risk?: string; category?: string; minimum?: number}, Group[]];
  file_rows: [Scoped & Pagination & {group?: string; minimum?: number; risk?: string; category?: string; sort?: string; descending?: boolean}, Page<FileRow>];
  matrix: [WorkspaceCall & {scope?: string; relative: string}, MatrixView];
  matrix_vault_preview: [MatrixTarget, VaultPreview];
  matrix_exclude: [MatrixTarget, string[]];
  matrix_exclusions: [undefined, string[]];
  matrix_include: [{path:string}, string[]];
  file_reveal: [FileOperation, {path:string}];
  file_exclude: [FileOperation, string[]];
  file_exclusions: [undefined, string[]];
  file_include: [{path:string; confirmed:true}, string[]];
  duplicates: [WorkspaceCall & {scope?: string; minimum: number}, unknown]; duplicates_cancel: [WorkspaceCall, unknown];
  cleanup_preview: [WorkspaceCall & {tool?: Workspace; ids: string[] | FileSelection}, Preview];
  cleanup_execute: [{workspace: Workspace; token: string; confirm_medium: boolean}, Receipt];
  reports: [WorkspaceCall, Receipt[]];
  directory_add: [{path: string; limit_bytes: number}, {id: string}];
  directory_remove: [{id: string}, unknown];
  directory_growth: [undefined, {events:GrowthEvent[];error:string}];
  directory_growth_preview: [{event_id:string;path:string}, VaultPreview];
  directory_rows: [Pagination & {id: string}, Page<FileRow>];
  vault_preview: [{paths: string[]; source: 'quota'}, VaultPreview];
  vault_recycle: [{token: string; confirmed: true}, {message?: string; error?: string}];
  vault_restore: [{id: string; destination: string; confirmed: true}, unknown];
  vault_purge: [{ids: string[]; confirmed: true; confirmation: string}, unknown];
  apps_scan: [{roots?: string[] | null}, unknown];
  app_rows: [Pagination & {source?: string}, Page<AppRow>];
  deps_scan: [undefined, unknown];
  deps_rows: [Pagination & {orphans?: boolean; config_only?: boolean}, Page<DependencyRow>];
  deps_details: [{id: string}, Dependency];
  deps_preview: [{ids: string[]; purge: boolean}, Plan];
  deps_uninstall: [{token: string; confirmed: true}, {message?: string; error?: string; residues?: Residues}];
  deps_residues: [undefined, Residues | null];
  deps_residue_recycle: [{token: string; ids: string[]; confirmed: true}, {residues: Residues; message?: string}];
  portable_register: [{path: string; name: string; dependencies: string[] | null; is_dependency: boolean}, DependencyRow];
  portable_keep: [{id: string; keep: boolean}, unknown];
  portable_preview: [{id: string}, VaultPreview];
  settings_save: [{theme?: Theme; model?: string; key?: string; long_trace_min_free_mib?: number},
    Omit<Boot, 'platform' | 'home' | 'app_sources'>];
  settings_clear_key: [undefined, Omit<Boot, 'platform' | 'home' | 'app_sources'>];
  cleanup_directory_check: [{path:string}, string];
  ai: [AiRequest, DesktopState['ai'] & {snapshot?:AiSample|AiFileSample}];
  ai_request: [{request: number}, {messages: {role: string; content: string}[]}];
  ai_cancel: [{request:number}|undefined, DesktopState['ai']];
  demo: [{enabled: boolean}, DemoState];
}
export type Action = keyof Calls
export type Args<A extends Action> = Calls[A][0] extends undefined ? [] : undefined extends Calls[A][0] ? [Calls[A][0]?] : [Calls[A][0]]
export type Reply<T> = {ok: true; data: T} | {ok: false; error: string}
export type Transport = <A extends Action>(action: A, ...args: Args<A>) => Promise<Calls[A][1]>
