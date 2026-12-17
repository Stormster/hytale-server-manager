use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::Manager;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;
use tokio::sync::Mutex;

mod tray;
mod window_fit;

/// Env var carrying this app's PID to the backend, which exits when the app is
/// gone (see `_start_parent_watchdog` in backend/main.py).
const PARENT_PID_ENV: &str = "HSM_PARENT_PID";

/// Set to "1" on the first backend spawned by this app process only, never on
/// a respawn after a crash: the backend then starts the servers marked "Start
/// when the manager opens" (backend/services/startup_autostart.py). Deciding
/// here means a webview reload or a backend crash can't start them again.
const AUTOSTART_SERVERS_ENV: &str = "HSM_AUTOSTART_SERVERS";

/// Passed by the login autostart entry: start hidden in the tray (or
/// minimized when there is no tray) instead of showing the window.
const MINIMIZED_ARG: &str = "--minimized";

/// Prefix of the `get_backend_port` error once the supervisor has given up;
/// the frontend stops polling when it sees it (src/api/client.ts).
const BACKEND_FAILED_PREFIX: &str = "BACKEND_FAILED: ";

/// Shared state holding the backend port and auth token once the backend reports ready.
/// Port uses std::sync::Mutex so both the async runtime and dev-mode thread can set/read it.
struct BackendState {
    port: Arc<std::sync::Mutex<Option<u16>>>,
    /// Token required for API requests; only set when backend is started by Tauri.
    auth_token: Mutex<Option<String>>,
    /// Set once the app starts exiting or restarting, before the backend is
    /// killed. Supervisors never respawn after it is set, and a child spawned
    /// concurrently is killed instead of stored.
    exiting: Arc<AtomicBool>,
    /// Set when the release supervisor stops retrying; returned by `get_backend_port`.
    failure: std::sync::Mutex<Option<String>>,
}

/// In dev (debug build): holds the Python process so we can kill it on exit.
struct DevBackendChild {
    child: std::sync::Mutex<Option<std::process::Child>>,
}

/// The managed state type for the dev backend. Managing and looking it up both
/// name this alias: Tauri state is keyed by exact type, so a lookup of the bare
/// `DevBackendChild` finds nothing and the dev backend outlives the app.
type DevBackendState = Arc<DevBackendChild>;

/// Inner state so we can replace the child when restarting the backend.
#[cfg(windows)]
struct BackendChildInner {
    child: Option<CommandChild>,
    job: Option<job::JobGuard>,
}
#[cfg(not(windows))]
struct BackendChildInner {
    child: Option<CommandChild>,
}

/// Holds the backend sidecar process so we can kill it when the app exits.
/// On Windows a Job Object with `KILL_ON_JOB_CLOSE` is used. Inner is in a
/// Mutex so we can replace the process when we auto-restart after a crash.
struct BackendChild {
    inner: std::sync::Mutex<BackendChildInner>,
}

impl BackendChild {
    /// Store a freshly spawned child, or kill it if the app has started exiting.
    /// The flag is checked under the same lock `kill_backend_child` takes, and
    /// `begin_shutdown` sets the flag before taking it, so a new child is either
    /// killed here or stored where the shutdown kill will find it.
    fn store_unless_exiting(&self, child: CommandChild, exiting: &AtomicBool) -> bool {
        #[cfg(windows)]
        let job = {
            let guard = job::assign_to_kill_on_close_job(child.pid());
            if guard.is_none() {
                eprintln!("[Tauri] Warning: could not create kill-on-close job object for backend");
            }
            guard
        };
        let Ok(mut guard) = self.inner.lock() else {
            let _ = child.kill();
            return false;
        };
        if exiting.load(Ordering::SeqCst) {
            drop(guard);
            let _ = child.kill();
            return false;
        }
        guard.child = Some(child);
        #[cfg(windows)]
        {
            // Replacing the old guard closes the previous (already exited) run's job.
            guard.job = job;
        }
        true
    }
}

impl Drop for BackendChild {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(child) = guard.child.take() {
                let _ = child.kill();
            }
            #[cfg(windows)]
            {
                guard.job = None;
            }
        }
    }
}

/// Kill the backend (sidecar or dev Python process) if it's still running. Safe to call multiple times.
fn kill_backend_child<R: tauri::Runtime>(app: &impl tauri::Manager<R>) {
    if let Some(backend) = app.try_state::<BackendChild>() {
        if let Ok(mut guard) = backend.inner.lock() {
            if let Some(child) = guard.child.take() {
                let _ = child.kill();
            }
            #[cfg(windows)]
            {
                guard.job = None;
            }
        }
    }
    if let Some(dev) = app.try_state::<DevBackendState>() {
        if let Ok(mut guard) = dev.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
            }
        }
    }
}

/// Mark the app as exiting, then kill the backend and remove the tray icon.
/// Every exit path (window close, `Exit`, `restart_app`, the updater's exit
/// hook) goes through here so no supervisor respawns the backend while the app
/// is going away, and no stale tray icon is left behind (the updater exits
/// with `std::process::exit`, which skips Tauri's own cleanup).
fn begin_shutdown<R: tauri::Runtime>(app: &impl tauri::Manager<R>) {
    if let Some(state) = app.try_state::<Arc<BackendState>>() {
        state.exiting.store(true, Ordering::SeqCst);
    }
    kill_backend_child(app);
    // The plugin saves on `RunEvent::Exit`, which the updater's `process::exit` and a
    // restart skip; save here so a resize made this session is kept on those paths too.
    window_fit::save_state(app.app_handle());
    tray::remove_before_exit(app.app_handle());
}

// ---------------------------------------------------------------------------
// Release-mode respawn policy
// ---------------------------------------------------------------------------
mod respawn {
    use std::time::Duration;

    pub const INITIAL_BACKOFF: Duration = Duration::from_millis(500);
    pub const MAX_BACKOFF: Duration = Duration::from_secs(10);
    /// A run that stayed up this long *after reporting ready* was healthy: its
    /// exit resets the failure count, so a crash after hours restarts quickly.
    /// Measured from ready, not spawn, so a slow import (30 s+ with an addon
    /// wheel) followed by a crash right after ready can't reset the count.
    pub const HEALTHY_UPTIME: Duration = Duration::from_secs(30);
    /// Failed runs in a row (spawn errors included) before giving up.
    pub const MAX_CONSECUTIVE_FAILURES: u32 = 6;

    #[derive(Debug, PartialEq, Eq)]
    pub enum Decision {
        RetryAfter(Duration),
        GiveUp,
    }

    #[derive(Default)]
    pub struct Policy {
        consecutive_failures: u32,
    }

    impl Policy {
        /// Decide what to do after a run ends. `up_since_ready` is how long the
        /// run lasted after reporting ready, or `None` if it never did.
        pub fn on_exit(&mut self, up_since_ready: Option<Duration>) -> Decision {
            if up_since_ready.is_some_and(|d| d >= HEALTHY_UPTIME) {
                self.consecutive_failures = 0;
            }
            self.consecutive_failures += 1;
            if self.consecutive_failures >= MAX_CONSECUTIVE_FAILURES {
                Decision::GiveUp
            } else {
                Decision::RetryAfter(backoff(self.consecutive_failures))
            }
        }

        pub fn consecutive_failures(&self) -> u32 {
            self.consecutive_failures
        }
    }

    /// 500 ms, 1 s, 2 s, 4 s, 8 s, then 10 s.
    pub fn backoff(failures: u32) -> Duration {
        let shift = failures.saturating_sub(1).min(16);
        INITIAL_BACKOFF
            .saturating_mul(1u32 << shift)
            .min(MAX_BACKOFF)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn backoff_doubles_from_500ms_and_caps_at_10s() {
            let ms: Vec<u128> = (1..=8).map(|n| backoff(n).as_millis()).collect();
            assert_eq!(
                ms,
                vec![500, 1000, 2000, 4000, 8000, 10_000, 10_000, 10_000]
            );
            assert_eq!(backoff(u32::MAX), MAX_BACKOFF);
        }

        #[test]
        fn rapid_failures_back_off_then_give_up() {
            let mut p = Policy::default();
            let mut delays = Vec::new();
            // Ends on the first GiveUp.
            while let Decision::RetryAfter(d) = p.on_exit(None) {
                delays.push(d.as_millis());
            }
            assert_eq!(delays, vec![500, 1000, 2000, 4000, 8000]);
            assert_eq!(p.consecutive_failures(), MAX_CONSECUTIVE_FAILURES);
        }

        #[test]
        fn ready_but_short_lived_runs_still_count_as_failures() {
            let mut p = Policy::default();
            for _ in 0..MAX_CONSECUTIVE_FAILURES - 1 {
                assert!(matches!(
                    p.on_exit(Some(Duration::from_secs(5))),
                    Decision::RetryAfter(_)
                ));
            }
            assert_eq!(p.on_exit(Some(Duration::from_secs(5))), Decision::GiveUp);
        }

        #[test]
        fn healthy_run_resets_the_count() {
            let mut p = Policy::default();
            for _ in 0..MAX_CONSECUTIVE_FAILURES - 1 {
                let _ = p.on_exit(None);
            }
            assert_eq!(
                p.on_exit(Some(HEALTHY_UPTIME)),
                Decision::RetryAfter(INITIAL_BACKOFF)
            );
            assert_eq!(p.consecutive_failures(), 1);
        }

        #[test]
        fn never_ready_runs_are_never_healthy() {
            let mut p = Policy::default();
            for _ in 0..MAX_CONSECUTIVE_FAILURES - 1 {
                let _ = p.on_exit(None);
            }
            assert_eq!(p.on_exit(None), Decision::GiveUp);
        }

        #[test]
        fn slow_start_then_crash_after_ready_still_gives_up() {
            // 40 s import, then a crash 1 s after ready, every time: total
            // uptime passes HEALTHY_UPTIME but time since ready never does.
            let mut p = Policy::default();
            let mut runs = 0;
            while let Decision::RetryAfter(_) = p.on_exit(Some(Duration::from_secs(1))) {
                runs += 1;
                assert!(runs < 100, "never gave up");
            }
            assert_eq!(p.consecutive_failures(), MAX_CONSECUTIVE_FAILURES);
        }
    }
}

/// Sleep without blocking an async worker (the tokio `time` feature isn't enabled).
async fn sleep(d: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(d)).await;
}

fn spawn_sidecar<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    token: Option<&str>,
    first_spawn: bool,
) -> Result<(tauri::async_runtime::Receiver<CommandEvent>, CommandChild), String> {
    let mut cmd = app
        .shell()
        .sidecar("server-manager-backend")
        .map_err(|e| format!("could not create sidecar command: {e}"))?;
    if let Some(t) = token {
        cmd = cmd.env("HYTALE_BACKEND_TOKEN", t);
    }
    cmd = cmd.env(PARENT_PID_ENV, std::process::id().to_string());
    // Explicit either way, so a value inherited from this process's own
    // environment never counts (the backend acts only on "1").
    cmd = cmd.env(AUTOSTART_SERVERS_ENV, if first_spawn { "1" } else { "0" });
    cmd.spawn().map_err(|e| e.to_string())
}

/// Release: run the bundled sidecar and restart it when it exits, with
/// exponential backoff. After `MAX_CONSECUTIVE_FAILURES` failed runs in a row
/// it stops and records why, which `get_backend_port` reports to the UI.
async fn supervise_sidecar<R: tauri::Runtime>(app: tauri::AppHandle<R>, state: Arc<BackendState>) {
    use respawn::Decision;

    let mut policy = respawn::Policy::default();
    let mut delay = Duration::ZERO;
    let mut first_spawn = true;
    loop {
        if !delay.is_zero() {
            sleep(delay).await;
        }
        if state.exiting.load(Ordering::SeqCst) {
            return;
        }
        let token = state.auth_token.lock().await.clone();
        let spawned = spawn_sidecar(&app, token.as_deref(), first_spawn);
        first_spawn = false;
        let (mut rx, child) = match spawned {
            Ok(pair) => pair,
            Err(e) => {
                eprintln!("[Tauri] Failed to spawn backend: {e}");
                match policy.on_exit(None) {
                    Decision::RetryAfter(d) => {
                        delay = d;
                        continue;
                    }
                    Decision::GiveUp => {
                        record_backend_failure(&state, policy.consecutive_failures());
                        return;
                    }
                }
            }
        };
        let Some(backend) = app.try_state::<BackendChild>() else {
            let _ = child.kill();
            return;
        };
        if !backend.store_unless_exiting(child, &state.exiting) {
            return;
        }

        let mut ready_at: Option<Instant> = None;
        let mut saw_terminated = false;
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(line_bytes) => {
                    let line = String::from_utf8_lossy(&line_bytes);
                    if let Some(port_str) = line.trim().strip_prefix("BACKEND_READY:") {
                        if let Ok(port_num) = port_str.parse::<u16>() {
                            *state.port.lock().unwrap() = Some(port_num);
                            ready_at.get_or_insert_with(Instant::now);
                            println!("[Tauri] Backend ready on port {port_num}");
                        }
                    }
                }
                CommandEvent::Terminated(_) => {
                    saw_terminated = true;
                    break;
                }
                _ => {}
            }
        }
        if !saw_terminated {
            // Stream ended without explicit process termination. Keep current port/state.
            // This avoids false "backend exited" restarts that can cause frontend disconnects.
            eprintln!(
                "[Tauri] Backend event stream ended without termination event; not restarting."
            );
            return;
        }
        *state.port.lock().unwrap() = None;
        if state.exiting.load(Ordering::SeqCst) {
            // Our own shutdown kill: the app is exiting, don't bring it back.
            return;
        }
        match policy.on_exit(ready_at.map(|t| t.elapsed())) {
            Decision::RetryAfter(d) => {
                eprintln!(
                    "[Tauri] Backend process exited; restarting in {} ms...",
                    d.as_millis()
                );
                delay = d;
            }
            Decision::GiveUp => {
                record_backend_failure(&state, policy.consecutive_failures());
                return;
            }
        }
    }
}

fn record_backend_failure(state: &BackendState, failures: u32) {
    let msg = format!(
        "{BACKEND_FAILED_PREFIX}The backend crashed or failed to start {failures} times in a \
         row, so it was not restarted again. Restart the app; if this keeps happening, \
         please report it."
    );
    eprintln!("[Tauri] {msg}");
    if let Ok(mut f) = state.failure.lock() {
        *f = Some(msg);
    }
}

// ---------------------------------------------------------------------------
// Windows: Job Object so the backend dies with the parent no matter what
// ---------------------------------------------------------------------------
#[cfg(windows)]
mod job {
    use std::mem;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    /// RAII guard — closing the last handle to the job kills every process in it
    /// (thanks to the `KILL_ON_JOB_CLOSE` flag).
    pub struct JobGuard(HANDLE);

    unsafe impl Send for JobGuard {}
    unsafe impl Sync for JobGuard {}

    impl Drop for JobGuard {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    /// Create a Job Object with `KILL_ON_JOB_CLOSE` and assign `pid` to it.
    /// Returns `None` on failure (non-fatal — the event-based cleanup still
    /// covers graceful exits).
    pub fn assign_to_kill_on_close_job(pid: u32) -> Option<JobGuard> {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }

            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                CloseHandle(job);
                return None;
            }

            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if process.is_null() {
                CloseHandle(job);
                return None;
            }

            let assigned = AssignProcessToJobObject(job, process);
            CloseHandle(process);
            if assigned == 0 {
                CloseHandle(job);
                return None;
            }

            Some(JobGuard(job))
        }
    }
}

/// Tauri command: return the backend port (or 0 if not ready yet).
#[tauri::command]
async fn get_backend_port(state: tauri::State<'_, Arc<BackendState>>) -> Result<u16, String> {
    if let Some(port) = *state.port.lock().map_err(|e| e.to_string())? {
        return Ok(port);
    }
    if let Some(msg) = state.failure.lock().map_err(|e| e.to_string())?.clone() {
        return Err(msg);
    }
    Err("Backend not ready yet".into())
}

/// Tauri command: return the backend auth token (for API requests). Empty when not running under Tauri or auth disabled.
#[tauri::command]
async fn get_backend_auth_token(
    state: tauri::State<'_, Arc<BackendState>>,
) -> Result<Option<String>, String> {
    let lock = state.auth_token.lock().await;
    Ok(lock.clone())
}

/// Relaunch the whole app (used after addon install / explicit restart).
/// Sync commands run on the main thread, where `restart()` skips the
/// ExitRequested/Exit events, so shut the backend down here first.
///
/// This is `AppHandle::restart` on the main thread (cleanup, then relaunch
/// with this process's arguments) minus `--minimized`: a manager started at
/// login must come back with its window open after a restart the user asked for.
#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    begin_shutdown(&app);
    let mut env = app.env();
    env.args_os = relaunch_args(env.args_os);
    app.cleanup_before_exit();
    tauri::process::restart(&env);
}

fn relaunch_args(args: Vec<std::ffi::OsString>) -> Vec<std::ffi::OsString> {
    args.into_iter().filter(|a| a != MINIMIZED_ARG).collect()
}

// ---------------------------------------------------------------------------
// Tray, launch at login, desktop notifications
// ---------------------------------------------------------------------------

/// When this app process started (ms since the epoch). The frontend ignores
/// server events older than this, e.g. replayed ones.
struct AppStartedAt(u64);

#[tauri::command]
fn app_started_at(started: tauri::State<'_, AppStartedAt>) -> u64 {
    started.0
}

/// A tray icon exists and can be seen (see src/tray.rs). Async: on Linux it
/// asks D-Bus, which must not block the main thread.
#[tauri::command]
async fn tray_available(app: tauri::AppHandle) -> bool {
    tray::available(&app)
}

/// The close button's "hide to tray". The frontend's close handler is the only
/// place that decides what closing does (a Rust `CloseRequested` handler would
/// run alongside it, since Tauri routes every close to the JS listener). This
/// still refuses to hide without a confirmed tray, so the window can't become
/// unreachable. Returns true when the window was hidden; on false the
/// frontend runs the normal exit flow.
#[tauri::command]
async fn hide_to_tray(app: tauri::AppHandle) -> bool {
    tray::hide_if_tray(&app)
}

#[tauri::command]
async fn set_tray_running(app: tauri::AppHandle, running: u32) {
    tray::set_running_count(&app, running);
}

/// Whether the app starts at login (the OS entry itself, not a stored flag).
#[tauri::command]
fn autostart_enabled(app: tauri::AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

/// Add or remove the login entry. Windows: a Run value, per user (the plugin
/// writes the machine-wide key instead when the manager runs elevated and may
/// write it). Linux: an XDG autostart file, pointing at $APPIMAGE for an
/// AppImage. Returns the new state.
#[tauri::command]
fn set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    let launcher = app.autolaunch();
    if enabled {
        launcher.enable().map_err(|e| e.to_string())?;
    } else {
        launcher.disable().map_err(|e| e.to_string())?;
    }
    launcher.is_enabled().map_err(|e| e.to_string())
}

/// Show a desktop notification. Best effort and never an error: the plugin
/// sends it in the background, so a missing notification daemon (Linux) only
/// means nothing appears. False only when it could not even be prepared.
#[tauri::command]
fn notify(app: tauri::AppHandle, title: String, body: String) -> bool {
    use tauri_plugin_notification::{NotificationExt, PermissionState};
    let notifications = app.notification();
    let granted = match notifications.permission_state() {
        Ok(PermissionState::Granted) => true,
        Ok(PermissionState::Denied) => false,
        _ => matches!(
            notifications.request_permission(),
            Ok(PermissionState::Granted)
        ),
    };
    granted
        && notifications
            .builder()
            .title(title)
            .body(body)
            .show()
            .is_ok()
}

// ---------------------------------------------------------------------------
// In-app updates (tauri-plugin-updater)
// ---------------------------------------------------------------------------
//
// The webview drives updates through these commands, not the plugin's own JS
// API: the plugin's `install` command hard-wires its exit hook to
// `cleanup_before_exit`, and on Windows the updater calls
// `std::process::exit(0)` right after starting the installer, so `RunEvent::Exit`
// and `Drop` never run. Building the updater here lets the hook call
// `begin_shutdown` (kill the sidecar, no respawn) so the installer can replace
// `server-manager-backend.exe`. The webview is not granted any `updater:*`
// permission, so it cannot install without this hook.
//
// Game servers are stopped gracefully by the frontend before `install` (see
// src/lib/appUpdater.ts); the hook only guarantees the sidecar is gone.
mod app_update {
    use super::begin_shutdown;
    use serde::Serialize;
    use std::future::Future;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;
    use std::task::Poll;
    use std::time::Duration;
    use tauri::ipc::Channel;
    use tauri::{AppHandle, Manager, State};
    use tauri_plugin_updater::{Update, UpdaterExt};

    /// Prefix of an `install_app_update` error after the exit hook already shut
    /// the backend down: the app can only recover by restarting
    /// (src/lib/appUpdater.ts looks for it).
    pub const RESTART_REQUIRED_PREFIX: &str = "RESTART_REQUIRED: ";
    /// `download_app_update` error when the user cancelled (src/lib/appUpdater.ts).
    pub const DOWNLOAD_CANCELLED: &str = "DOWNLOAD_CANCELLED";

    /// The whole check request (latest.json is a few KB).
    const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
    /// No bytes for this long = stalled; applies to the check and the download.
    const STALL_TIMEOUT: Duration = Duration::from_secs(60);
    /// Upper bound for the whole download, so a trickling connection can't hang forever.
    const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
    /// Asking the local backend whether servers are running, right before installing.
    const STATUS_TIMEOUT: Duration = Duration::from_secs(3);

    struct Pending {
        update: Update,
        bytes: Option<Vec<u8>>,
    }

    /// The update found by the last check, its bytes once downloaded, and the
    /// id of the last download attempt the frontend cancelled.
    pub struct PendingUpdate {
        state: std::sync::Mutex<Option<Pending>>,
        cancel: tokio::sync::watch::Sender<u64>,
    }

    impl Default for PendingUpdate {
        fn default() -> Self {
            Self {
                state: std::sync::Mutex::new(None),
                cancel: tokio::sync::watch::channel(0).0,
            }
        }
    }

    #[derive(Serialize)]
    pub struct UpdateInfo {
        version: String,
        current_version: String,
        date: Option<String>,
        notes: Option<String>,
        /// How this copy was installed: "nsis", "msi", "deb", "rpm", "appimage",
        /// or "unknown" (dev build, or a build that was not bundled).
        installer: &'static str,
    }

    #[derive(Clone, Serialize)]
    #[serde(tag = "event", content = "data")]
    pub enum DownloadEvent {
        Started { content_length: Option<u64> },
        Progress { chunk_length: usize },
        Finished,
    }

    pub fn installer_name() -> &'static str {
        use tauri::utils::{config::BundleType, platform::bundle_type};
        match bundle_type() {
            Some(BundleType::Nsis) => "nsis",
            Some(BundleType::Msi) => "msi",
            Some(BundleType::Deb) => "deb",
            Some(BundleType::Rpm) => "rpm",
            Some(BundleType::AppImage) => "appimage",
            _ => "unknown",
        }
    }

    fn lock(pending: &PendingUpdate) -> Result<std::sync::MutexGuard<'_, Option<Pending>>, String> {
        pending
            .state
            .lock()
            .map_err(|_| "Update state is unavailable; restart the app.".to_string())
    }

    #[tauri::command]
    pub async fn check_app_update(
        app: AppHandle,
        pending: State<'_, PendingUpdate>,
    ) -> Result<Option<UpdateInfo>, String> {
        let hook_app = app.clone();
        let updater = app
            .updater_builder()
            .timeout(CHECK_TIMEOUT)
            .configure_client(|client| client.read_timeout(STALL_TIMEOUT))
            .on_before_exit(move || {
                // Windows only: runs after the package is verified and right
                // before the installer starts; the process then exits.
                // Deliberately not the plugin's default `cleanup_before_exit`:
                // it hides every window, so if starting the installer then
                // fails the user would be left with an invisible app instead
                // of the error and its "Restart manager" button. The tray icon
                // is removed by `begin_shutdown`, so the exit leaves no stale
                // icon behind.
                begin_shutdown(&hook_app);
            })
            .build()
            .map_err(|e| e.to_string())?;
        let found = updater.check().await.map_err(|e| e.to_string())?;

        let mut guard = lock(&pending)?;
        let Some(update) = found else {
            *guard = None;
            return Ok(None);
        };
        let info = UpdateInfo {
            version: update.version.clone(),
            current_version: update.current_version.clone(),
            date: update.date.map(|d| d.to_string()),
            notes: update.body.clone(),
            installer: installer_name(),
        };
        // A periodic re-check must not throw away a finished download of the same version.
        let keep_bytes = guard
            .as_mut()
            .filter(|p| p.update.version == update.version)
            .and_then(|p| p.bytes.take());
        *guard = Some(Pending {
            update,
            bytes: keep_bytes,
        });
        Ok(Some(info))
    }

    /// Resolves once `cancel_app_update(attempt)` has been called, including
    /// before this started waiting.
    async fn cancelled(mut rx: tokio::sync::watch::Receiver<u64>, attempt: u64) {
        if rx
            .wait_for(|cancelled| *cancelled == attempt)
            .await
            .is_err()
        {
            // Sender gone (app shutting down): never report a cancel.
            std::future::pending::<()>().await;
        }
    }

    /// `attempt` is a frontend-chosen id, unique per download, that
    /// `cancel_app_update` names; a cancel sent before this command starts
    /// still counts.
    #[tauri::command]
    pub async fn download_app_update(
        pending: State<'_, PendingUpdate>,
        on_event: Channel<DownloadEvent>,
        attempt: u64,
    ) -> Result<(), String> {
        let mut update = lock(&pending)?
            .as_ref()
            .map(|p| p.update.clone())
            .ok_or("No update to download. Check for updates first.")?;
        update.timeout = Some(DOWNLOAD_TIMEOUT);

        let mut started = false;
        let download = update.download(
            |chunk_length, content_length| {
                if !started {
                    started = true;
                    let _ = on_event.send(DownloadEvent::Started { content_length });
                }
                let _ = on_event.send(DownloadEvent::Progress { chunk_length });
            },
            || {
                let _ = on_event.send(DownloadEvent::Finished);
            },
        );
        let mut download = std::pin::pin!(download);
        let mut cancelled = std::pin::pin!(cancelled(pending.cancel.subscribe(), attempt));
        // Whichever finishes first; dropping the download future aborts the request.
        let outcome = std::future::poll_fn(|cx| {
            if cancelled.as_mut().poll(cx).is_ready() {
                return Poll::Ready(None);
            }
            download.as_mut().poll(cx).map(Some)
        })
        .await;
        let bytes = match outcome {
            None => return Err(DOWNLOAD_CANCELLED.into()),
            Some(result) => result.map_err(|e| e.to_string())?,
        };

        let mut guard = lock(&pending)?;
        match guard.as_mut() {
            Some(p) if p.update.version == update.version => {
                p.bytes = Some(bytes);
                Ok(())
            }
            _ => Err("A newer check replaced this update. Try again.".into()),
        }
    }

    /// Stop the `download_app_update` with this `attempt` id, running or about
    /// to start. Nothing has been stopped or installed during a download, so
    /// cancelling is always safe.
    #[tauri::command]
    pub fn cancel_app_update(pending: State<'_, PendingUpdate>, attempt: u64) {
        pending.cancel.send_replace(attempt);
    }

    #[tauri::command]
    pub async fn install_app_update(
        app: AppHandle,
        pending: State<'_, PendingUpdate>,
    ) -> Result<(), String> {
        if cfg!(debug_assertions) {
            return Err("Updates can't be installed from a development build.".into());
        }
        if lock(&pending)?.as_ref().is_none_or(|p| p.bytes.is_none()) {
            return Err("Download the update before installing it.".into());
        }

        // Defence in depth: the frontend stops servers and checks, but never
        // install (on Windows the Job Object would kill a running server) unless
        // the backend itself says nothing is running, starting or updating.
        ensure_servers_idle(&app).await?;

        let (update, bytes) = {
            let mut guard = lock(&pending)?;
            match guard.as_mut() {
                Some(p) if p.bytes.is_some() => {
                    (p.update.clone(), p.bytes.take().unwrap_or_default())
                }
                _ => return Err("Download the update before installing it.".into()),
            }
        };

        // Blocking: on Linux a .deb install waits for the pkexec password
        // prompt; on Windows a successful install never returns (exit(0)).
        let result = tauri::async_runtime::spawn_blocking(move || update.install(bytes))
            .await
            .map_err(|e| e.to_string())?;
        result.map_err(|e| {
            let exiting = app
                .try_state::<Arc<super::BackendState>>()
                .is_some_and(|s| s.exiting.load(Ordering::SeqCst));
            if exiting {
                // The exit hook already stopped the backend for good.
                format!("{RESTART_REQUIRED_PREFIX}{e}")
            } else {
                e.to_string()
            }
        })
    }

    async fn ensure_servers_idle(app: &AppHandle) -> Result<(), String> {
        const UNKNOWN: &str = "Could not confirm with the manager's backend that no server is \
                               running, so the update was not installed. Try again in a moment.";
        let state = app.try_state::<Arc<super::BackendState>>().ok_or(UNKNOWN)?;
        let port = (*state.port.lock().map_err(|_| UNKNOWN)?).ok_or(UNKNOWN)?;
        let token = state.auth_token.lock().await.clone();
        let status = tauri::async_runtime::spawn_blocking(move || {
            backend_status::fetch(port, token.as_deref(), STATUS_TIMEOUT)
        })
        .await
        .map_err(|_| UNKNOWN.to_string())?
        .map_err(|e| format!("{UNKNOWN} ({e})"))?;
        match backend_status::busy_reason(&status) {
            Some(reason) => Err(format!("{reason}, so the update was not installed.")),
            None => Ok(()),
        }
    }

    #[cfg(test)]
    mod cancel_tests {
        use super::cancelled;
        use std::future::Future;
        use std::task::{Context, Poll, Waker};

        /// Polls once: a watch future that is ready resolves on its first poll.
        fn finishes(fut: impl Future<Output = ()>) -> bool {
            let mut fut = std::pin::pin!(fut);
            let mut cx = Context::from_waker(Waker::noop());
            matches!(fut.as_mut().poll(&mut cx), Poll::Ready(()))
        }

        #[test]
        fn cancel_sent_before_the_download_starts_still_counts() {
            let (tx, _keep) = tokio::sync::watch::channel(0u64);
            tx.send_replace(7);
            assert!(finishes(cancelled(tx.subscribe(), 7)));
        }

        #[test]
        fn only_the_named_attempt_is_cancelled() {
            let (tx, _keep) = tokio::sync::watch::channel(0u64);
            tx.send_replace(7);
            assert!(!finishes(cancelled(tx.subscribe(), 8)));
            let rx = tx.subscribe();
            let waiter = cancelled(rx, 9);
            tx.send_replace(9);
            assert!(finishes(waiter));
        }
    }

    /// Minimal HTTP/1.0 client for the backend's `GET /api/server/status`
    /// (std only; no HTTP client crate for one local request).
    pub(super) mod backend_status {
        use std::io::{Read, Write};
        use std::net::{SocketAddr, TcpStream};
        use std::time::Duration;

        pub fn fetch(
            port: u16,
            token: Option<&str>,
            timeout: Duration,
        ) -> Result<serde_json::Value, String> {
            let addr = SocketAddr::from(([127, 0, 0, 1], port));
            let mut stream =
                TcpStream::connect_timeout(&addr, timeout).map_err(|e| e.to_string())?;
            stream
                .set_read_timeout(Some(timeout))
                .map_err(|e| e.to_string())?;
            stream
                .set_write_timeout(Some(timeout))
                .map_err(|e| e.to_string())?;
            let auth = token
                .map(|t| format!("X-Backend-Token: {t}\r\n"))
                .unwrap_or_default();
            let request = format!(
                "GET /api/server/status HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\n{auth}Connection: close\r\n\r\n"
            );
            stream
                .write_all(request.as_bytes())
                .map_err(|e| e.to_string())?;
            let mut raw = Vec::new();
            stream.read_to_end(&mut raw).map_err(|e| e.to_string())?;
            parse_response(&raw)
        }

        pub fn parse_response(raw: &[u8]) -> Result<serde_json::Value, String> {
            let split = raw
                .windows(4)
                .position(|w| w == b"\r\n\r\n")
                .ok_or("malformed HTTP response")?;
            let head = String::from_utf8_lossy(&raw[..split]);
            let status_line = head.lines().next().unwrap_or_default();
            if status_line.split_whitespace().nth(1) != Some("200") {
                return Err(format!("backend answered {status_line}"));
            }
            serde_json::from_slice(&raw[split + 4..]).map_err(|e| e.to_string())
        }

        /// Why installing now would hurt a server, or None when all is idle.
        /// `running` also covers instances still starting (backend `_starting`).
        pub fn busy_reason(status: &serde_json::Value) -> Option<String> {
            match status.get("update_in_progress").and_then(|v| v.as_str()) {
                Some("") => return Some("A game server update is in progress".into()),
                Some(inst) => return Some(format!("A game server update is in progress ({inst})")),
                None => {}
            }
            let listed = status
                .get("running_instances")
                .and_then(|v| v.as_array())
                .map_or(0, |a| a.len());
            let running = status.get("running").and_then(|v| v.as_bool());
            match (listed, running) {
                (0, Some(false)) => None,
                (0, Some(true)) => Some("A server is starting".into()),
                (0, None) => Some("The backend's server status is unreadable".into()),
                (1, _) => Some("A server is still running".into()),
                (n, _) => Some(format!("{n} servers are still running")),
            }
        }

        #[cfg(test)]
        mod tests {
            use super::*;
            use serde_json::json;
            use std::net::TcpListener;

            #[test]
            fn idle_only_when_nothing_runs_starts_or_updates() {
                let idle =
                    json!({"running": false, "running_instances": [], "update_in_progress": null});
                assert_eq!(busy_reason(&idle), None);
                let starting =
                    json!({"running": true, "running_instances": [], "update_in_progress": null});
                assert!(busy_reason(&starting).unwrap().contains("starting"));
                let two = json!({"running": true, "running_instances": [{"name": "a"}, {"name": "b"}], "update_in_progress": null});
                assert!(busy_reason(&two).unwrap().starts_with("2 servers"));
                let updating = json!({"running": false, "running_instances": [], "update_in_progress": "survival"});
                assert!(busy_reason(&updating).unwrap().contains("survival"));
                // The backend sets "" when no instance is active; still busy.
                let unnamed =
                    json!({"running": false, "running_instances": [], "update_in_progress": ""});
                assert!(busy_reason(&unnamed)
                    .unwrap()
                    .contains("update is in progress"));
                assert!(
                    busy_reason(&json!({})).is_some(),
                    "unknown shape must not read as idle"
                );
            }

            #[test]
            fn parses_only_200_json() {
                let ok =
                    b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"running\":false}";
                assert_eq!(parse_response(ok).unwrap(), json!({"running": false}));
                assert!(parse_response(b"HTTP/1.1 401 Unauthorized\r\n\r\n{}").is_err());
                assert!(parse_response(b"HTTP/1.1 200 OK\r\n\r\nnot json").is_err());
                assert!(parse_response(b"garbage").is_err());
            }

            #[test]
            fn fetch_sends_token_and_reads_status() {
                let listener = TcpListener::bind("127.0.0.1:0").unwrap();
                let port = listener.local_addr().unwrap().port();
                let server = std::thread::spawn(move || {
                    let (mut conn, _) = listener.accept().unwrap();
                    let mut buf = [0u8; 1024];
                    let n = conn.read(&mut buf).unwrap();
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    conn.write_all(
                        b"HTTP/1.1 200 OK\r\n\r\n{\"running\":true,\"running_instances\":[]}",
                    )
                    .unwrap();
                    req
                });
                let status = fetch(port, Some("tok"), Duration::from_secs(2)).unwrap();
                let req = server.join().unwrap();
                assert!(req.starts_with("GET /api/server/status HTTP/1.0\r\n"));
                assert!(req.contains("X-Backend-Token: tok\r\n"));
                assert!(busy_reason(&status).is_some());
            }

            /// Manual check against a real, idle backend. Start it with APPDATA
            /// pointing at an empty temp dir, or its startup will reconcile (stop)
            /// servers from your real manager's running_servers.json:
            /// HSM_LIVE_BACKEND_PORT=<port> HSM_LIVE_BACKEND_TOKEN=<token> \
            ///   cargo test --lib live_backend -- --ignored
            #[test]
            #[ignore = "needs a running backend"]
            fn live_backend_idle_status_and_token_check() {
                let port: u16 = std::env::var("HSM_LIVE_BACKEND_PORT")
                    .expect("HSM_LIVE_BACKEND_PORT")
                    .parse()
                    .unwrap();
                let token =
                    std::env::var("HSM_LIVE_BACKEND_TOKEN").expect("HSM_LIVE_BACKEND_TOKEN");
                let status = fetch(port, Some(&token), Duration::from_secs(3)).unwrap();
                assert_eq!(busy_reason(&status), None, "{status}");
                assert!(fetch(port, Some("wrong-token"), Duration::from_secs(3)).is_err());
                assert!(fetch(port, None, Duration::from_secs(3)).is_err());
            }

            #[test]
            fn unreachable_backend_is_an_error() {
                let port = TcpListener::bind("127.0.0.1:0")
                    .unwrap()
                    .local_addr()
                    .unwrap()
                    .port();
                assert!(fetch(port, None, Duration::from_millis(500)).is_err());
            }
        }
    }
}

pub fn run() {
    let started_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let start_minimized = std::env::args_os().any(|a| a == MINIMIZED_ARG);
    tauri::Builder::default()
        // First, per its docs: a second launch must hand over before anything
        // else starts (a second backend on the same data would be dangerous).
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !args.iter().any(|a| a == MINIMIZED_ARG) {
                tray::show_main_window(app);
            }
        }))
        // Visibility is not restored: setup decides it (`--minimized`), and a
        // manager that exits while hidden in the tray must still open next time.
        // First-run sizing and pulling a restored window back on screen: window_fit.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(window_fit::state_flags())
                .build(),
        )
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![MINIMIZED_ARG]),
        ))
        .plugin(tauri_plugin_notification::init())
        .manage(app_update::PendingUpdate::default())
        .manage(AppStartedAt(started_at_ms))
        .manage(tray::TrayState::default())
        .setup(move |app| {
            // Before the backend: the dev branch below returns early.
            tray::create(app.handle());
            // After the plugin restored the saved state, before the window may show.
            window_fit::fit_main_window(app.handle());
            tray::show_at_startup(app.handle(), start_minimized);

            let auth_token: String = {
                use rand::Rng;
                let mut bytes = [0u8; 32];
                rand::thread_rng().fill(&mut bytes);
                bytes.iter().map(|b| format!("{:02x}", b)).collect()
            };
            let port = Arc::new(std::sync::Mutex::new(None));
            let exiting = Arc::new(AtomicBool::new(false));
            let state = Arc::new(BackendState {
                port: port.clone(),
                auth_token: Mutex::new(Some(auth_token.clone())),
                exiting: exiting.clone(),
                failure: std::sync::Mutex::new(None),
            });
            app.manage(state.clone());

            if cfg!(debug_assertions) {
                // Dev mode: run backend from Python source so we see output and avoid frozen-exe issues
                // Exe is at repo/src-tauri/target/debug/app.exe -> go up to repo and join backend
                let backend_dir = match std::env::current_exe()
                    .ok()
                    .and_then(|p| p.parent().map(|q| q.to_path_buf()))
                    .and_then(|p| p.parent().map(|q| q.to_path_buf()))
                    .and_then(|p| p.parent().map(|q| q.to_path_buf()))
                    .and_then(|p| p.parent().map(|q| q.to_path_buf()))
                    .map(|p| p.join("backend"))
                {
                    Some(d) if d.is_dir() => d,
                    _ => {
                        eprintln!("[Tauri] Dev backend: could not find backend dir next to exe");
                        return Ok(());
                    }
                };
                let dev_child = Arc::new(DevBackendChild {
                    child: std::sync::Mutex::new(None),
                });
                app.manage::<DevBackendState>(dev_child.clone());
                let auth = auth_token.clone();
                std::thread::spawn(move || {
                    use std::io::{BufRead, BufReader};
                    use std::process::{Command, Stdio};
                    let mut first_spawn = true;
                    loop {
                        if exiting.load(Ordering::SeqCst) {
                            break;
                        }
                        *port.lock().unwrap() = None;
                        let mut cmd = Command::new(if cfg!(windows) { "py" } else { "python3" });
                        cmd.current_dir(&backend_dir)
                            .stdout(Stdio::piped())
                            .stderr(Stdio::inherit());
                        // Forward dev env (e.g. HSM_DEV_ADDON from `tauri:dev:addons`); `tauri dev` via cmd/npx
                        // must not drop these before they reach the Python child.
                        for (key, val) in std::env::vars() {
                            if (key.starts_with("HSM_") && key != AUTOSTART_SERVERS_ENV)
                                || (key.starts_with("HYTALE_") && key != "HYTALE_BACKEND_TOKEN")
                            {
                                cmd.env(key, val);
                            }
                        }
                        if first_spawn {
                            cmd.env(AUTOSTART_SERVERS_ENV, "1");
                        } else {
                            cmd.env_remove(AUTOSTART_SERVERS_ENV);
                        }
                        first_spawn = false;
                        cmd.env("HYTALE_BACKEND_TOKEN", &auth);
                        cmd.env(PARENT_PID_ENV, std::process::id().to_string());
                        if cfg!(windows) {
                            cmd.args(["-3", "main.py"]);
                        } else {
                            cmd.arg("main.py");
                        }
                        let mut child = match cmd.spawn() {
                            Ok(c) => c,
                            Err(e) => {
                                eprintln!("[Tauri] Dev backend spawn failed: {e}");
                                std::thread::sleep(std::time::Duration::from_secs(2));
                                continue;
                            }
                        };
                        let stdout = child.stdout.take();
                        {
                            // Same check-under-lock as BackendChild::store_unless_exiting.
                            let mut guard = dev_child.child.lock().unwrap();
                            if exiting.load(Ordering::SeqCst) {
                                let _ = child.kill();
                                break;
                            }
                            *guard = Some(child);
                        }
                        if let Some(stdout) = stdout {
                            // Bytes, not lines(): dev Python on Windows writes the
                            // codepage to a pipe, and lines() stops at the first
                            // non-UTF-8 line. Keep reading to EOF after READY too,
                            // so the backend's later stdout writes never hit a
                            // closed pipe.
                            let reader = BufReader::new(stdout);
                            for chunk in reader.split(b'\n').map_while(Result::ok) {
                                let line = String::from_utf8_lossy(&chunk);
                                if let Some(port_str) = line.trim().strip_prefix("BACKEND_READY:") {
                                    if let Ok(port_num) = port_str.parse::<u16>() {
                                        *port.lock().unwrap() = Some(port_num);
                                        println!("[Tauri] Backend ready on port {port_num}");
                                    }
                                }
                            }
                        }
                        // Wait for exit while the child stays in DevBackendChild, so
                        // kill_backend_child can still reach it during shutdown.
                        loop {
                            {
                                let mut guard = dev_child.child.lock().unwrap();
                                match guard.as_mut().map(|c| c.try_wait()) {
                                    None => break, // taken and killed by kill_backend_child
                                    Some(Ok(None)) => {}
                                    Some(_) => {
                                        guard.take();
                                        break;
                                    }
                                }
                            }
                            std::thread::sleep(Duration::from_millis(250));
                        }
                        if exiting.load(Ordering::SeqCst) {
                            break;
                        }
                        eprintln!("[Tauri] Backend process exited; restarting...");
                        std::thread::sleep(Duration::from_millis(500));
                    }
                });
                return Ok(());
            }

            // Release: the bundled sidecar, supervised (restarted with backoff if it exits).
            #[cfg(windows)]
            let inner = BackendChildInner {
                child: None,
                job: None,
            };
            #[cfg(not(windows))]
            let inner = BackendChildInner { child: None };
            app.manage(BackendChild {
                inner: std::sync::Mutex::new(inner),
            });
            tauri::async_runtime::spawn(supervise_sidecar(app.handle().clone(), state.clone()));

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_backend_port,
            get_backend_auth_token,
            restart_app,
            app_started_at,
            tray_available,
            hide_to_tray,
            set_tray_running,
            autostart_enabled,
            set_autostart,
            notify,
            app_update::check_app_update,
            app_update::download_app_update,
            app_update::cancel_app_update,
            app_update::install_app_update
        ])
        // Backend is killed in ExitRequested, and again in Exit as a safety net;
        // the exiting flag is set first so the supervisor doesn't respawn it. The
        // Job Object (Windows) and the backend's parent watchdog (POSIX, see
        // backend/main.py) handle the catastrophic cases.
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| match event {
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
                begin_shutdown(app_handle);
            }
            _ => {}
        });
}

#[cfg(test)]
mod shell_tests {
    use super::{relaunch_args, MINIMIZED_ARG};
    use std::ffi::OsString;

    #[test]
    fn restart_drops_minimized_and_keeps_the_rest() {
        let args: Vec<OsString> = ["app.exe", MINIMIZED_ARG, "--other", "x"]
            .iter()
            .map(OsString::from)
            .collect();
        let expected: Vec<OsString> = ["app.exe", "--other", "x"]
            .iter()
            .map(OsString::from)
            .collect();
        assert_eq!(relaunch_args(args), expected);
    }
}
