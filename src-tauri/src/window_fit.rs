//! Main window placement at startup, on top of tauri-plugin-window-state.
//!
//! The plugin remembers size, position and maximized state between launches, but it
//! cannot decide two things this module does:
//!
//! * First run (no saved state yet): open at about 80% of the monitor's work area,
//!   clamped to a sensible range, and centered, instead of the small default in
//!   tauri.conf.json.
//! * A restored window that no longer fits: the plugin skips the saved position when
//!   no monitor shows it (and its test is against the whole monitor, not the work
//!   area, so a title bar under the taskbar passes), but it still applies the saved
//!   size. After a monitor was unplugged or the resolution dropped, that leaves an
//!   oversized window or one whose title bar cannot be reached. This pulls it back.
//!
//! Neither path touches visibility: `tray::show_at_startup` still decides whether the
//! window appears (`--minimized` keeps it hidden).

use tauri::{
    AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Runtime, WebviewWindow,
};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

const MAIN_WINDOW: &str = "main";

/// Smallest window (logical px); matches `minWidth`/`minHeight` in tauri.conf.json.
const MIN_W: f64 = 920.0;
const MIN_H: f64 = 575.0;
/// Largest first-run window (logical px).
const MAX_W: f64 = 1600.0;
const MAX_H: f64 = 1000.0;
/// Share of the work area a first-run window takes.
const FIRST_RUN_SHARE: f64 = 0.8;

/// A restored window keeps at least this much width (physical px) on one work area.
const MIN_VISIBLE_W: i64 = 160;
/// Height of the strip along the top edge that must stay reachable (title bar).
const TITLE_STRIP_H: i64 = 48;
/// Windows reports the outer rect including invisible resize borders; allow for them.
const EDGE_SLOP: i64 = 16;

/// What the plugin saves and restores: everything but visibility. Visibility is decided
/// at startup (`--minimized`), and a manager that exits while hidden in the tray must
/// still open next time.
pub fn state_flags() -> StateFlags {
    StateFlags::all() & !StateFlags::VISIBLE
}

/// Save the window state now. Exits that skip `RunEvent::Exit` (the updater, a restart)
/// would otherwise lose a resize made since the last save. Best effort.
///
/// Runs on the main thread (inline when already there) and waits briefly: the plugin
/// holds its state lock while it reads the window, and the main thread takes the same
/// lock when it handles a move or resize, so doing this from another thread could
/// deadlock the exit.
pub fn save_state<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    let task = move || {
        if let Err(e) = handle.save_window_state(state_flags()) {
            eprintln!("[Tauri] Could not save the window state: {e}");
        }
        let _ = tx.send(());
    };
    if app.run_on_main_thread(task).is_ok() {
        let _ = rx.recv_timeout(std::time::Duration::from_millis(1500));
    }
}

/// An axis-aligned rectangle in physical pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rect {
    x: i64,
    y: i64,
    w: i64,
    h: i64,
}

impl Rect {
    fn right(&self) -> i64 {
        self.x + self.w
    }
    fn bottom(&self) -> i64 {
        self.y + self.h
    }
    fn overlap_area(&self, other: &Rect) -> i64 {
        let w = self.right().min(other.right()) - self.x.max(other.x);
        let h = self.bottom().min(other.bottom()) - self.y.max(other.y);
        if w > 0 && h > 0 {
            w * h
        } else {
            0
        }
    }
}

/// First-run window size in logical px for a work area of `work_w` x `work_h` logical px.
fn first_run_size(work_w: f64, work_h: f64) -> (f64, f64) {
    let w = (work_w * FIRST_RUN_SHARE).clamp(MIN_W, MAX_W);
    let h = (work_h * FIRST_RUN_SHARE).clamp(MIN_H, MAX_H);
    (w, h)
}

/// Whether the saved-state file content holds a usable entry for the main window.
fn has_saved_main_state(json: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(json)
        .ok()
        .and_then(|v| v.get(MAIN_WINDOW)?.get("width")?.as_u64())
        .is_some_and(|w| w > 0)
}

/// Whether `win` can be used where it is: its title strip is reachable on one work area.
fn reachable(win: Rect, areas: &[Rect]) -> bool {
    areas.iter().any(|a| {
        let overlap_w = win.right().min(a.right()) - win.x.max(a.x);
        overlap_w >= MIN_VISIBLE_W.min(win.w)
            && win.y >= a.y - EDGE_SLOP
            && win.y + TITLE_STRIP_H <= a.bottom()
    })
}

/// Whether `win` is larger than `area` (beyond the invisible borders).
fn oversized(win: Rect, area: Rect) -> bool {
    win.w > area.w + EDGE_SLOP * 2 || win.h > area.h + EDGE_SLOP * 2
}

/// The work area `win` overlaps most, else the first one (the primary monitor's).
fn best_area(win: Rect, areas: &[Rect]) -> Option<Rect> {
    areas
        .iter()
        .copied()
        .max_by_key(|a| win.overlap_area(a))
        .filter(|a| win.overlap_area(a) > 0)
        .or_else(|| areas.first().copied())
}

/// Outer size to use for `win` on `area`: unchanged unless it does not fit.
fn fitted_outer_size(win: Rect, area: Rect) -> (i64, i64) {
    (win.w.min(area.w), win.h.min(area.h))
}

/// Top-left that centers a `w` x `h` window on `area`. A window larger than the area
/// keeps its top-left corner on it, so the overflow goes off the bottom and right and
/// the title bar stays reachable.
fn centered(area: Rect, w: i64, h: i64) -> (i64, i64) {
    (
        area.x + ((area.w - w) / 2).max(0),
        area.y + ((area.h - h) / 2).max(0),
    )
}

fn work_areas<R: Runtime>(win: &WebviewWindow<R>) -> Vec<Rect> {
    let mut monitors = win.available_monitors().unwrap_or_default();
    // The primary monitor first: it is the fallback when nothing overlaps.
    if let Ok(Some(primary)) = win.primary_monitor() {
        if let Some(i) = monitors
            .iter()
            .position(|m| m.position() == primary.position() && m.size() == primary.size())
        {
            monitors.swap(0, i);
        }
    }
    monitors
        .iter()
        .map(|m| {
            let a = m.work_area();
            Rect {
                x: a.position.x as i64,
                y: a.position.y as i64,
                w: a.size.width as i64,
                h: a.size.height as i64,
            }
        })
        .collect()
}

fn outer_rect<R: Runtime>(win: &WebviewWindow<R>) -> Option<Rect> {
    let pos = win.outer_position().ok()?;
    let size = win.outer_size().ok()?;
    Some(Rect {
        x: pos.x as i64,
        y: pos.y as i64,
        w: size.width as i64,
        h: size.height as i64,
    })
}

/// Width and height the frame adds around the content (physical px). Zero off Windows,
/// where the window manager draws the frame and the window cannot measure it yet.
fn frame_size<R: Runtime>(win: &WebviewWindow<R>) -> (i64, i64) {
    if !cfg!(windows) {
        return (0, 0);
    }
    match (win.inner_size(), win.outer_size()) {
        (Ok(inner), Ok(outer)) => (
            (outer.width as i64 - inner.width as i64).max(0),
            (outer.height as i64 - inner.height as i64).max(0),
        ),
        _ => (0, 0),
    }
}

/// Set the window's outer size (physical px, fitted to `area`) and center it on `area`.
fn place_centered<R: Runtime>(win: &WebviewWindow<R>, area: Rect, outer_w: i64, outer_h: i64) {
    // set_size takes the inner size; the frame is the difference between the two.
    let (frame_w, frame_h) = frame_size(win);
    let scale = win.scale_factor().unwrap_or(1.0);
    let min_inner_w = (MIN_W * scale).ceil() as i64;
    let min_inner_h = (MIN_H * scale).ceil() as i64;
    let inner_w = (outer_w - frame_w).max(min_inner_w);
    let inner_h = (outer_h - frame_h).max(min_inner_h);
    let _ = win.set_size(PhysicalSize::new(inner_w as u32, inner_h as u32));
    let (x, y) = centered(area, inner_w + frame_w, inner_h + frame_h);
    let _ = win.set_position(PhysicalPosition::new(x as i32, y as i32));
}

/// Run once in `setup`, after the plugin has restored the saved state and before the
/// window is shown. Never shows, hides or focuses the window.
pub fn fit_main_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(win) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    let first_run = match app.path().app_config_dir() {
        Ok(dir) => {
            let saved = std::fs::read_to_string(dir.join(app.filename())).unwrap_or_default();
            !has_saved_main_state(&saved)
        }
        // No config dir: nothing was ever saved, but also nothing to decide on.
        Err(_) => false,
    };

    if first_run {
        let monitor = win
            .current_monitor()
            .ok()
            .flatten()
            .or_else(|| win.primary_monitor().ok().flatten());
        let Some(monitor) = monitor else { return };
        let scale = monitor.scale_factor();
        let work = monitor.work_area();
        let (w, h) = first_run_size(
            work.size.width as f64 / scale,
            work.size.height as f64 / scale,
        );
        // Measure the frame before resizing, then center the size we asked for. Reading
        // the size back after set_size is not reliable on Linux: the window manager
        // applies it later, and a never-shown window reports stale geometry.
        let (frame_w, frame_h) = frame_size(&win);
        let outer_w = (w * scale).round() as i64 + frame_w;
        let outer_h = (h * scale).round() as i64 + frame_h;
        let _ = win.set_size(LogicalSize::new(w, h));
        let area = Rect {
            x: work.position.x as i64,
            y: work.position.y as i64,
            w: work.size.width as i64,
            h: work.size.height as i64,
        };
        let (x, y) = centered(area, outer_w, outer_h);
        let _ = win.set_position(PhysicalPosition::new(x as i32, y as i32));
        return;
    }

    // Checking a restored window needs its real geometry before it is shown. Windows
    // has it; on Linux the window manager has not placed the window yet, and the
    // plugin's own restore is left as it is.
    if !cfg!(windows) {
        return;
    }

    // A maximized window is the OS's to place.
    if win.is_maximized().unwrap_or(false) {
        return;
    }
    let (Some(outer), areas) = (outer_rect(&win), work_areas(&win)) else {
        return;
    };
    let Some(area) = best_area(outer, &areas) else {
        return;
    };
    if reachable(outer, &areas) && !oversized(outer, area) {
        return;
    }
    let (w, h) = fitted_outer_size(outer, area);
    place_centered(&win, area, w, h);
}

#[cfg(test)]
mod tests {
    use super::*;

    const LAPTOP: Rect = Rect {
        x: 0,
        y: 0,
        w: 1366,
        h: 728,
    };
    const FHD: Rect = Rect {
        x: 0,
        y: 0,
        w: 1920,
        h: 1040,
    };
    // A second monitor to the right of FHD.
    const RIGHT: Rect = Rect {
        x: 1920,
        y: 0,
        w: 2560,
        h: 1400,
    };

    #[test]
    fn first_run_takes_80_percent() {
        let (w, h) = first_run_size(1920.0, 1040.0);
        assert_eq!((w, h), (1536.0, 832.0));
    }

    #[test]
    fn first_run_never_exceeds_the_maximum() {
        assert_eq!(first_run_size(3840.0, 2100.0), (MAX_W, MAX_H));
    }

    #[test]
    fn first_run_never_goes_below_the_minimum() {
        assert_eq!(first_run_size(1000.0, 600.0), (MIN_W, MIN_H));
        // A work area smaller than the minimum still asks for the minimum, never less.
        assert_eq!(first_run_size(800.0, 500.0), (MIN_W, MIN_H));
    }

    #[test]
    fn first_run_on_a_small_laptop_fits_the_work_area() {
        // 1366x768 at 100%: work area about 1366x728.
        let (w, h) = first_run_size(1366.0, 728.0);
        assert!(w <= 1366.0 && h <= 728.0);
        // 1366x768 at 125%: logical work area about 1092x582, the minimum applies.
        assert_eq!(first_run_size(1092.0, 582.0), (MIN_W, MIN_H));
    }

    #[test]
    fn saved_state_detection() {
        assert!(has_saved_main_state(
            r#"{"main":{"width":1200,"height":800}}"#
        ));
        assert!(!has_saved_main_state(""));
        assert!(!has_saved_main_state("not json"));
        assert!(!has_saved_main_state("{}"));
        assert!(!has_saved_main_state(r#"{"main":{"width":0,"height":0}}"#));
        assert!(!has_saved_main_state(r#"{"other":{"width":900}}"#));
    }

    #[test]
    fn a_window_on_a_connected_monitor_is_left_alone() {
        let win = Rect {
            x: 100,
            y: 80,
            w: 1200,
            h: 700,
        };
        assert!(reachable(win, &[FHD]));
        assert!(!oversized(win, FHD));
        // Snapped to the left edge: invisible resize border puts x slightly negative.
        let snapped = Rect {
            x: -7,
            y: 0,
            w: 974,
            h: 1047,
        };
        assert!(reachable(snapped, &[FHD]));
        assert!(!oversized(snapped, FHD));
    }

    #[test]
    fn a_window_on_a_removed_monitor_is_unreachable() {
        let on_right = Rect {
            x: 2400,
            y: 100,
            w: 1600,
            h: 1000,
        };
        assert!(reachable(on_right, &[FHD, RIGHT]));
        assert!(!reachable(on_right, &[FHD]));
    }

    #[test]
    fn a_title_bar_under_the_taskbar_or_above_the_screen_is_unreachable() {
        let below = Rect {
            x: 100,
            y: 1030,
            w: 1000,
            h: 600,
        };
        assert!(!reachable(below, &[FHD]));
        let above = Rect {
            x: 100,
            y: -200,
            w: 1000,
            h: 600,
        };
        assert!(!reachable(above, &[FHD]));
    }

    #[test]
    fn only_a_sliver_on_screen_is_unreachable() {
        let sliver = Rect {
            x: 1900,
            y: 100,
            w: 1000,
            h: 600,
        };
        assert!(!reachable(sliver, &[FHD]));
    }

    #[test]
    fn a_window_from_a_bigger_monitor_is_shrunk() {
        let win = Rect {
            x: 200,
            y: 100,
            w: 2400,
            h: 1300,
        };
        assert!(oversized(win, LAPTOP));
        assert_eq!(fitted_outer_size(win, LAPTOP), (1366, 728));
        let smaller = Rect {
            x: 100,
            y: 100,
            w: 1200,
            h: 650,
        };
        assert_eq!(fitted_outer_size(smaller, LAPTOP), (1200, 650));
    }

    #[test]
    fn the_overlapping_work_area_wins_else_the_primary() {
        let win = Rect {
            x: 2000,
            y: 100,
            w: 1000,
            h: 600,
        };
        assert_eq!(best_area(win, &[FHD, RIGHT]), Some(RIGHT));
        let lost = Rect {
            x: 9000,
            y: 100,
            w: 1000,
            h: 600,
        };
        assert_eq!(best_area(lost, &[FHD, RIGHT]), Some(FHD));
        assert_eq!(best_area(lost, &[]), None);
    }

    #[test]
    fn centering_uses_the_work_area_origin() {
        assert_eq!(centered(FHD, 1000, 600), (460, 220));
        assert_eq!(centered(RIGHT, 1000, 600), (1920 + 780, 400));
    }

    #[test]
    fn a_window_taller_than_the_work_area_keeps_its_title_bar_on_screen() {
        // 1366x768 at 150%: the minimum window is taller than the work area.
        let small = Rect {
            x: 0,
            y: 0,
            w: 1366,
            h: 696,
        };
        let (x, y) = centered(small, 1400, 917);
        assert_eq!((x, y), (0, 0));
        let win = Rect {
            x,
            y,
            w: 1400,
            h: 917,
        };
        assert!(reachable(win, &[small]));
        // On a second monitor the corner stays on that monitor.
        assert_eq!(centered(RIGHT, 3000, 1500), (1920, 0));
    }
}
