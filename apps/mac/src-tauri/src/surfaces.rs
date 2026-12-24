//! Per-PID offscreen webview surface manifests under `~/.annotator/surfaces/<pid>.json`.
//!
//! Any desktop app that renders webviews offscreen (where macOS Accessibility exposes no
//! `AXWebArea`) can advertise its active webview rects and a loopback hit-test endpoint here.
//! The Swift capture helper reads these manifests during hover and selection; the Rust core
//! owns the canonical runtime path and prunes stale manifests for exited processes on startup.

use std::path::{Path, PathBuf};

/// Canonical runtime directory for per-PID surface manifests: `~/.annotator/surfaces`.
pub fn directory(home: &Path) -> PathBuf {
    home.join(".annotator/surfaces")
}

/// Removes `<pid>.json` files in `dir` whose process no longer exists (`ESRCH`).
/// Never touches running processes, `EPERM` processes, or non-PID filenames.
pub fn prune_stale(dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else { continue };
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(pid) = stem.parse::<i32>() else { continue };
        if pid <= 0 {
            continue;
        }
        if !process_exists(pid) && std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
}

const ESRCH: i32 = 3;

pub(crate) fn process_exists(pid: i32) -> bool {
    // SAFETY: `kill(pid, 0)` performs only an existence/permission check and sends no signal.
    let rc = unsafe { kill(pid, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() != Some(ESRCH)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service_url;
    use crate::testutil::temp_dir;
    use serde::{Deserialize, Serialize};

    const MAX_MANIFEST_BYTES: u64 = 256 * 1024;

    #[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
    #[serde(rename_all = "camelCase")]
    struct SurfaceFrame {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    }

    impl SurfaceFrame {
        fn is_usable(&self) -> bool {
            self.x.is_finite()
                && self.y.is_finite()
                && self.width.is_finite()
                && self.height.is_finite()
                && self.width >= 2.0
                && self.height >= 2.0
        }

        fn contains(&self, x: f64, y: f64) -> bool {
            x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
        }

        fn area(&self) -> f64 {
            self.width * self.height
        }
    }

    #[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
    #[serde(rename_all = "camelCase")]
    struct SurfaceEntry {
        id: String,
        #[serde(default)]
        label: Option<String>,
        #[serde(default)]
        window_id: Option<u32>,
        frame: SurfaceFrame,
        hit_test_url: String,
        token: String,
    }

    impl SurfaceEntry {
        fn is_valid(&self) -> bool {
            !self.id.trim().is_empty()
                && !self.token.trim().is_empty()
                && self.frame.is_usable()
                && service_url::loopback(&self.hit_test_url).is_some()
        }
    }

    #[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
    #[serde(rename_all = "camelCase")]
    struct SurfaceManifest {
        pid: i32,
        surfaces: Vec<SurfaceEntry>,
    }

    fn load_for_pid(dir: &Path, expected_pid: i32) -> Vec<SurfaceEntry> {
        if expected_pid <= 0 {
            return Vec::new();
        }
        let path = dir.join(format!("{expected_pid}.json"));
        let Ok(meta) = std::fs::metadata(&path) else { return Vec::new() };
        if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_MANIFEST_BYTES {
            return Vec::new();
        }
        let Ok(data) = std::fs::read(&path) else { return Vec::new() };
        let Ok(manifest) = serde_json::from_slice::<SurfaceManifest>(&data) else { return Vec::new() };
        if manifest.pid != expected_pid {
            return Vec::new();
        }
        manifest.surfaces.into_iter().filter(SurfaceEntry::is_valid).collect()
    }

    fn match_surface<'a>(
        surfaces: &'a [SurfaceEntry],
        x: f64,
        y: f64,
        window_id: Option<u32>,
    ) -> Option<&'a SurfaceEntry> {
        surfaces
            .iter()
            .enumerate()
            .filter(|(_, surface)| {
                surface.is_valid()
                    && surface.frame.contains(x, y)
                    && match (surface.window_id, window_id) {
                        (Some(expected), Some(actual)) => expected == actual,
                        _ => true,
                    }
            })
            .min_by(|(idx_a, a), (idx_b, b)| {
                a.frame
                    .area()
                    .total_cmp(&b.frame.area())
                    .then_with(|| idx_b.cmp(idx_a))
            })
            .map(|(_, surface)| surface)
    }

    fn sample_entry(id: &str, url: &str) -> SurfaceEntry {
        SurfaceEntry {
            id: id.into(),
            label: Some("API Panel".into()),
            window_id: None,
            frame: SurfaceFrame { x: 100.0, y: 100.0, width: 600.0, height: 400.0 },
            hit_test_url: url.into(),
            token: "secret-token".into(),
        }
    }

    #[test]
    fn validates_loopback_urls_and_pid_match() {
        let dir = temp_dir("surfaces");
        std::fs::create_dir_all(&dir).unwrap();

        let manifest = SurfaceManifest {
            pid: 4242,
            surfaces: vec![
                sample_entry("ok-ipv4", "http://127.0.0.1:49152/hit-test"),
                sample_entry("ok-localhost", "http://localhost:49152/hit-test"),
                sample_entry("ok-ipv6", "http://[::1]:49152/hit-test"),
                sample_entry("bad-remote", "https://evil.example/hit-test"),
                sample_entry("bad-lan", "http://192.168.1.5:49152/hit-test"),
                sample_entry("bad-userinfo", "http://127.0.0.1@evil.example/hit-test"),
                sample_entry("bad-query", "http://127.0.0.1:49152/hit-test?x=1"),
                SurfaceEntry { token: "   ".into(), ..sample_entry("bad-empty-token", "http://127.0.0.1:49152/hit-test") },
            ],
        };
        std::fs::write(dir.join("4242.json"), serde_json::to_vec(&manifest).unwrap()).unwrap();

        let loaded = load_for_pid(&dir, 4242);
        let ids: Vec<&str> = loaded.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["ok-ipv4", "ok-localhost", "ok-ipv6"]);

        // PID mismatch in filename vs manifest body is rejected.
        std::fs::write(dir.join("9999.json"), serde_json::to_vec(&manifest).unwrap()).unwrap();
        assert!(load_for_pid(&dir, 9999).is_empty());

        // Malformed JSON returns empty without failing.
        std::fs::write(dir.join("5555.json"), b"{ not json").unwrap();
        assert!(load_for_pid(&dir, 5555).is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn matches_smallest_surface_and_respects_window_id() {
        let outer = SurfaceEntry {
            id: "outer".into(),
            label: Some("Workspace".into()),
            window_id: Some(7),
            frame: SurfaceFrame { x: 0.0, y: 0.0, width: 1000.0, height: 800.0 },
            hit_test_url: "http://127.0.0.1:9000/hit-test".into(),
            token: "tok".into(),
        };
        let inner = SurfaceEntry {
            id: "inner".into(),
            label: Some("API Panel".into()),
            window_id: Some(7),
            frame: SurfaceFrame { x: 200.0, y: 200.0, width: 300.0, height: 200.0 },
            hit_test_url: "http://127.0.0.1:9000/hit-test".into(),
            token: "tok".into(),
        };
        let surfaces = vec![outer, inner];
        assert_eq!(match_surface(&surfaces, 250.0, 250.0, Some(7)).unwrap().id, "inner");
        assert_eq!(match_surface(&surfaces, 50.0, 50.0, Some(7)).unwrap().id, "outer");
        assert!(match_surface(&surfaces, 250.0, 250.0, Some(8)).is_none());
    }

    #[test]
    fn prunes_only_exited_pid_manifests() {
        let dir = temp_dir("surfaces-prune");
        std::fs::create_dir_all(&dir).unwrap();
        let current_pid = std::process::id() as i32;
        // Spawn and reap a short-lived child to guarantee a dead PID.
        let mut child = std::process::Command::new("/usr/bin/true").spawn().unwrap();
        let dead_pid = child.id() as i32;
        let _ = child.wait();

        let live_file = dir.join(format!("{current_pid}.json"));
        let dead_file = dir.join(format!("{dead_pid}.json"));
        let unrelated = dir.join("readme.json");
        std::fs::write(&live_file, b"{}").unwrap();
        std::fs::write(&dead_file, b"{}").unwrap();
        std::fs::write(&unrelated, b"{}").unwrap();

        assert_eq!(prune_stale(&dir), 1);
        assert!(live_file.exists());
        assert!(!dead_file.exists());
        assert!(unrelated.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
