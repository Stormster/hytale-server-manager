// ---- Settings ----
export interface InstanceServerSettings {
  ram_min_gb?: number | null;
  ram_max_gb?: number | null;
  startup_args?: string[];
  /** Seconds a stop waits for the world save before the server is killed (backend default if unset). */
  stop_timeout_seconds?: number | null;
  /** Crash auto-restart switch; unset means on. */
  auto_restart?: boolean;
  /** Start this server when the manager opens (once per app launch; default off). */
  start_on_launch?: boolean;
}

export interface AppSettings {
  root_dir: string;
  active_instance: string;
  default_root_dir?: string;
  /** Sync provider (e.g. "OneDrive") when root_dir sits inside a synced folder. */
  root_dir_cloud_sync?: string | null;
  onboarding_completed?: boolean;
  instance_server_settings?: Record<string, InstanceServerSettings>;
  instance_ports?: Record<string, { game?: number; webserver?: number }>;
  /** Whether a license key is saved locally (full key is never returned by the API). */
  experimental_addon_license_key_set?: boolean;
  /** Masked preview of the saved license key, e.g. HM-E...7890. */
  experimental_addon_license_key_preview?: string | null;
  /** Close button hides the app to the tray (effective value; default on). */
  close_to_tray?: boolean;
  /** Crash and auto-restart desktop notifications (effective value; default on). */
  desktop_notifications?: boolean;
  /** The one-time "still running in the tray" notice was shown. */
  tray_hint_shown?: boolean;
}

// ---- Instances ----
export interface MissingInstances {
  root_dir: string;
  root_exists: boolean;
  missing: string[];
}

export interface Instance {
  name: string;
  installed: boolean;
  /** The server has created a world (it has run at least once). Absent from older backends. */
  has_world?: boolean;
  version: string;
  patchline: string;
  game_port?: number;
  webserver_port?: number;
  last_backup_created?: string | null;
}

// ---- Server ----
export interface RunningInstanceInfo {
  name: string;
  game_port: number | null;
  uptime_seconds: number | null;
  ram_mb: number | null;
  cpu_percent: number | null;
  /** Shutting down (saving the world); the process is still up. */
  stopping?: boolean;
  /** Seconds since the stop began, while stopping. */
  stop_elapsed_seconds?: number | null;
  /** Graceful window before the backend kills it (of the stop in progress, else the configured one). */
  stop_timeout_seconds?: number | null;
}

export interface InstanceExitInfo {
  exit_time: string;
  exit_code: number;
}

export interface ServerStatus {
  installed: boolean;
  running: boolean;
  running_instance: string | null;
  running_instances: RunningInstanceInfo[];
  uptime_seconds: number | null;
  last_exit_time: string | null;
  last_exit_code: number | null;
  /** Per-instance last exit info keyed by instance name */
  last_exits?: Record<string, InstanceExitInfo>;
  ram_mb: number | null;
  cpu_percent: number | null;
  players: number | null;
  /** Instance name being updated, or null if no update in progress */
  update_in_progress: string | null;
  /** Instances an old manager backend is still stopping (after a relaunch); they can't start yet. */
  stopping_elsewhere?: string[];
  /** Crash auto-restart state, only for instances with something to show (see backend/services/autorestart.py). */
  auto_restart?: Record<string, AutoRestartState>;
}

/**
 * /api/server/status `auto_restart[name]` (backend/services/autorestart.py `_crash_payload` plus
 * `enabled`). Only present for instances that crashed or are restarting.
 */
export interface AutoRestartState {
  instance?: string;
  /** Down after a crash: restart pending, postponed, cancelled or given up. */
  crashed?: boolean;
  restart_pending: boolean;
  /** ISO UTC time the restart fires. */
  restart_at?: string | null;
  restart_in_seconds?: number | null;
  /** Why a due restart waits: updating, backing_up, restoring, deleting, renaming, stopping_elsewhere. */
  postponed_reason?: string | null;
  /** Restarts used in the current crash series. */
  attempt?: number;
  max_attempts?: number;
  gave_up?: boolean;
  /** The user (or a stop, restore, delete...) cancelled the pending restart. */
  cancelled?: boolean;
  last_exit_code?: number | null;
  exit_reason?: string | null;
  last_crash_at?: string | null;
  last_restart_at?: string | null;
  log_tail?: string[];
  message?: string | null;
  /** The per-instance auto-restart switch (default on). */
  enabled?: boolean;
}

// ---- Mods ----
export interface Mod {
  name: string;
  /** Human-readable title from manifest.json (Group Name Version), fallback to filename */
  displayName?: string;
  /** Plugin data folder (Group_Name convention), e.g. Nitrado_WebServer */
  dataFolder?: string;
  /** Whether the data folder exists on disk (plugin has created it) */
  dataFolderExists?: boolean;
  /** "plugin" | "pack" | "plugin_pack" - detected from manifest Main + IncludesAssetPack */
  modType?: "plugin" | "pack" | "plugin_pack";
  path: string;
  enabled: boolean;
  required: boolean;
}

// ---- Updater ----
export interface UpdaterLocalStatus {
  installed_version: string;
  installed_patchline: string;
}

export interface UpdaterFullStatus {
  installed_version: string;
  installed_patchline: string;
  remote_release: string | null;
  remote_prerelease: string | null;
  remote_error?: string | null;
  remote_error_kind?: string | null;
  update_available: boolean;
  can_switch_release: boolean;
  can_switch_prerelease: boolean;
  switch_to_release_is_downgrade: boolean;
  switch_to_prerelease_is_downgrade: boolean;
}

// ---- Backups ----
/** Hytale world/universe snapshot (from --backup or /backup). Stored in Server/backups/. */
export interface HytaleWorldBackup {
  filename: string;
  path: string;
  created: string | null;
  size_bytes: number;
  archived: boolean;
}

export interface Backup {
  folder_name: string;
  /** "scheduled" backups are taken by the backup schedule and are the only ones retention deletes. */
  backup_type: "manual" | "pre-update" | "scheduled";
  label: string;
  display_title: string;
  display_detail: string;
  from_version: string | null;
  from_patchline: string | null;
  to_version: string | null;
  to_patchline: string | null;
  created: string | null;
  has_server: boolean;
  /** Total folder size in bytes; null until recorded (older backups are filled in lazily). */
  size_bytes: number | null;
}

// ---- Backup schedule (/api/backup-schedule) ----
export type BackupScheduleMode = "off" | "interval" | "daily";

export interface BackupScheduleSettings {
  mode: BackupScheduleMode;
  /** 1 to 168. */
  interval_hours: number;
  /** "HH:MM", local time of the machine running the backend. */
  daily_time: string;
  /** 1 to 1000. */
  keep_last: number;
  /** 0 to 3650; 0 keeps by count only. */
  keep_days: number;
  backup_before_update: boolean;
}

/** Body of PUT /api/backup-schedule/{instance}: a null field means "leave unchanged". */
export type BackupScheduleUpdate = {
  [K in keyof BackupScheduleSettings]: BackupScheduleSettings[K] | null;
};

export interface BackupScheduleResult {
  /** "ok" | "failed" | "skipped" */
  status: string;
  message?: string | null;
  kind?: "world_snapshot" | "full" | null;
  backup?: string | null;
  started_at: string | null;
  finished_at: string | null;
  deleted?: string[];
  retention_error?: string;
}

export interface BackupScheduleStatus {
  instance: string;
  settings: BackupScheduleSettings;
  enabled: boolean;
  /** ISO UTC. */
  next_run_at: string | null;
  next_run_in_seconds: number | null;
  last_run_at: string | null;
  last_success_at: string | null;
  last_result: BackupScheduleResult | null;
  /** "world_snapshot" | "full" while a run is in progress. */
  in_progress: string | null;
  /** Why the run is waiting, e.g. "updating", "starting", "stopping", "restoring". */
  deferred_reason: string | null;
  running_backup_method: "world_snapshot" | "unavailable";
  world_backup_dir: string | null;
}

export interface BackupScheduleList {
  scheduler_running: boolean;
  instances: Record<string, BackupScheduleStatus>;
}

// ---- Config Files ----
export interface ConfigFileContent {
  content: string;
}

export interface WorldsList {
  worlds: string[];
}

export interface LatestLog {
  filename: string;
  content: string;
}

// ---- Auth ----
export interface AuthStatus {
  has_credentials: boolean;
}

export interface AuthHealth {
  has_credentials: boolean;
  auth_valid: boolean;
  auth_expired: boolean;
  error_kind: string | null;
  error: string | null;
}

// ---- Info ----
export interface AppInfo {
  manager_version: string;
  java_ok: boolean;
  /** Display text: "Java 25.0.1 (path)", "Java 25+ required, found 21 (path)" or a not-found message. */
  java_version: string;
  java_path?: string | null;
  java_major?: number | null;
  java_required_major?: number;
  has_downloader: boolean;
  github_repo: string;
  report_url: string;
  /** True if Experimental addon loaded (addons/experimental_addon.whl or .pyz present) */
  experimental_addon_loaded?: boolean;
  /** True if addon file is present on disk (whl/pyz), even if not loaded yet. */
  experimental_addon_installed?: boolean;
  /** Version parsed from installed wheel/pyz METADATA, if known. */
  experimental_addon_installed_version?: string | null;
  /** Feature IDs reported by addon when license is valid (e.g. ["json_checker"]) */
  experimental_addon_features?: string[];
  /** Per-feature overrides: feature_id -> false = off. Unset = on by default. */
  experimental_addon_feature_flags?: Record<string, boolean>;
  /** Platform from backend: win32, linux, darwin, etc. */
  platform?: string;
  /** Dev-only remote management (HSM_ENABLE_REMOTE=1 on backend). */
  remote_enabled?: boolean;
  /** Unix timestamp (seconds) when addon update snapshot was checked. */
  experimental_addon_update_checked_at?: number;
  /** Latest addon version from update service, if known. */
  experimental_addon_latest_version?: string | null;
  /** Version reported by last update check (usually matches installed when up to date). */
  experimental_addon_current_version?: string | null;
  /** Whether addon update is available for the saved license key. */
  experimental_addon_update_available?: boolean;
  /** Additional reason (already_latest, no_compatible_release, no_license_key, etc). */
  experimental_addon_update_reason?: string | null;
  /** Optional check error from update service (for diagnostics). */
  experimental_addon_update_error?: string | null;
}

export interface ManagerUpdateInfo {
  update_available: boolean;
  latest_version: string;
  download_url: string;
  /** True when GitHub release check failed (network/rate limit). */
  check_failed?: boolean;
  error?: string | null;
}

// ---- SSE Events ----
export interface SSEStatusEvent {
  message: string;
}

export interface SSEProgressEvent {
  percent: number;
  detail: string;
}

export interface SSEDoneEvent {
  ok: boolean;
  message: string;
  code?: string;
  can_skip_backup?: boolean;
}

export interface SSEOutputEvent {
  line: string;
}

export interface SSEConsoleDoneEvent {
  code: number;
}
