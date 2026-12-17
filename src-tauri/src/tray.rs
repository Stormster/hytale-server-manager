//! System tray icon, and the rule that the window is never hidden without one.
//!
//! The tray has "Open", "Stop all servers" and "Quit". Stop all and Quit only
//! show the window and emit an event: the frontend runs its graceful stop
//! (src/components/AppLifecycleProvider.tsx), so quitting from the tray asks
//! and waits exactly like closing the window used to.
//!
//! Whether the close button hides the window is decided in the frontend's
//! close handler, the only close handler there is (see `hide_to_tray`). Without
//! a confirmed tray that handler runs the normal exit flow; this module also
//! refuses to hide then, so the window can never vanish with no tray icon.
//!
//! Linux: the tray needs libayatana-appindicator3 (or libappindicator3) and a
//! StatusNotifierItem host. Stock GNOME has neither host nor fallback, so the
//! icon can be built and still be invisible. The tray only counts as available
//! there when the library loads and `org.kde.StatusNotifierWatcher` owns a
//! name on the session bus; this is checked again every time it is asked,
//! because a login autostart can run before the panel is up.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime};

const TRAY_ID: &str = "main";
const MAIN_WINDOW: &str = "main";
const TOOLTIP: &str = "Hytale Server Manager";
/// Emitted to the frontend; it runs its graceful stop-all (no exit).
pub const EVENT_STOP_ALL: &str = "tray-stop-all";
/// Emitted to the frontend; it runs its normal exit flow.
pub const EVENT_QUIT: &str = "tray-quit";

#[derive(Default)]
pub struct TrayState {
    built: AtomicBool,
}

/// Build the tray icon. Never panics: a missing appindicator library on Linux
/// panics inside the tray crate, so it is checked first and the build is
/// guarded too. Returns whether the icon was built.
pub fn create<R: Runtime>(app: &AppHandle<R>) -> bool {
    #[cfg(target_os = "linux")]
    if !linux::appindicator_loadable() {
        eprintln!(
            "[Tauri] No tray: libayatana-appindicator3 (or libappindicator3) is not installed"
        );
        return false;
    }
    let built = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| build(app))) {
        Ok(Ok(())) => true,
        Ok(Err(e)) => {
            eprintln!("[Tauri] Could not create the tray icon: {e}");
            false
        }
        Err(_) => {
            eprintln!("[Tauri] Creating the tray icon panicked; continuing without it");
            false
        }
    };
    if let Some(state) = app.try_state::<TrayState>() {
        state.built.store(built, Ordering::SeqCst);
    }
    built
}

fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let open = MenuItem::with_id(
        app,
        "open",
        "Open Hytale Server Manager",
        true,
        None::<&str>,
    )?;
    let stop_all = MenuItem::with_id(app, "stop_all", "Stop all servers", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &stop_all, &separator, &quit])?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(TOOLTIP)
        .menu(&menu)
        // Left click opens the window; the menu is on right click.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main_window(app),
            "stop_all" => {
                // Shown so the stop's progress (and a "force stop?" question
                // if a server won't stop) is visible.
                show_main_window(app);
                let _ = app.emit(EVENT_STOP_ALL, ());
            }
            "quit" => {
                show_main_window(app);
                let _ = app.emit(EVENT_QUIT, ());
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// The tray icon exists and (on Linux) a tray host is there to show it.
pub fn available<R: Runtime>(app: &AppHandle<R>) -> bool {
    let built = app
        .try_state::<TrayState>()
        .is_some_and(|s| s.built.load(Ordering::SeqCst));
    built && host_present()
}

#[cfg(target_os = "linux")]
fn host_present() -> bool {
    linux::status_notifier_host_present()
}

#[cfg(not(target_os = "linux"))]
fn host_present() -> bool {
    true
}

/// Show, unminimize and focus the main window.
pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// Hide the main window to the tray, only when a tray is confirmed; otherwise
/// leave the window alone. Returns true when it was hidden (false tells the
/// caller to run the exit flow instead).
pub fn hide_if_tray<R: Runtime>(app: &AppHandle<R>) -> bool {
    let Some(win) = app.get_webview_window(MAIN_WINDOW) else {
        return false;
    };
    available(app) && win.hide().is_ok()
}

/// Startup with `--minimized` (login autostart): stay hidden in the tray, or
/// start minimized when there is none. Otherwise show and focus as usual.
pub fn show_at_startup<R: Runtime>(app: &AppHandle<R>, minimized: bool) {
    let Some(win) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    if !minimized {
        let _ = win.show();
        let _ = win.set_focus();
    } else if !available(app) {
        // Minimize first so the window appears minimized, not open then minimized.
        let _ = win.minimize();
        let _ = win.show();
    }
}

/// "N servers running" for the tooltip; the frontend reports N from its status polling.
pub fn set_running_count<R: Runtime>(app: &AppHandle<R>, running: u32) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(tooltip_text(running)));
    }
}

pub fn tooltip_text(running: u32) -> String {
    match running {
        0 => TOOLTIP.to_string(),
        1 => format!("{TOOLTIP}: 1 server running"),
        n => format!("{TOOLTIP}: {n} servers running"),
    }
}

/// Remove the icon before the process exits, so Windows keeps no stale icon
/// (the updater exits with `std::process::exit`, which skips Tauri's own
/// cleanup). Safe from any thread: on the main thread it runs inline, else it
/// waits briefly for the main thread to do it.
pub fn remove_before_exit<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let task = move || {
        if let Some(tray) = handle.remove_tray_by_id(TRAY_ID) {
            let _ = tray.set_visible(false);
        }
        if let Some(state) = handle.try_state::<TrayState>() {
            state.built.store(false, Ordering::SeqCst);
        }
        let _ = tx.send(());
    };
    if app.run_on_main_thread(task).is_ok() {
        let _ = rx.recv_timeout(Duration::from_secs(2));
    }
}

/// `gdbus call ... NameHasOwner` prints `(true,)` when the name has an owner.
#[cfg(any(target_os = "linux", test))]
fn parse_name_has_owner(stdout: &str) -> bool {
    stdout.trim() == "(true,)"
}

#[cfg(target_os = "linux")]
mod linux {
    use std::process::{Command, Stdio};

    /// The libraries the tray crate loads (libappindicator-sys), in its order.
    const LIBS: [&str; 4] = [
        "libayatana-appindicator3.so.1",
        "libappindicator3.so.1",
        "libayatana-appindicator3.so",
        "libappindicator3.so",
    ];

    pub fn appindicator_loadable() -> bool {
        // SAFETY: loading a system library runs its initialisers; these are
        // the same libraries the tray crate itself loads.
        LIBS.iter()
            .any(|name| unsafe { libloading::Library::new(name) }.is_ok())
    }

    /// A StatusNotifierItem host is running (KDE, Ubuntu's GNOME, XFCE with
    /// the plugin...). Unknown counts as absent: closing then quits.
    pub fn status_notifier_host_present() -> bool {
        let out = Command::new("gdbus")
            .args([
                "call",
                "--session",
                "--timeout",
                "2",
                "--dest",
                "org.freedesktop.DBus",
                "--object-path",
                "/org/freedesktop/DBus",
                "--method",
                "org.freedesktop.DBus.NameHasOwner",
                "org.kde.StatusNotifierWatcher",
            ])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output();
        matches!(out, Ok(o) if o.status.success()
            && super::parse_name_has_owner(&String::from_utf8_lossy(&o.stdout)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tooltip_counts_running_servers() {
        assert_eq!(tooltip_text(0), "Hytale Server Manager");
        assert_eq!(tooltip_text(1), "Hytale Server Manager: 1 server running");
        assert_eq!(tooltip_text(3), "Hytale Server Manager: 3 servers running");
    }

    #[test]
    fn name_has_owner_output() {
        assert!(parse_name_has_owner("(true,)\n"));
        assert!(!parse_name_has_owner("(false,)\n"));
        assert!(!parse_name_has_owner(""));
        assert!(!parse_name_has_owner("Error: GDBus.Error:..."));
    }
}
