//! Sets up, refreshes and removes the optional Chrome extension's native helper.
//!
//! A setup is Chrome's native messaging manifest for `com.nckrtl.annotator.chrome`. It points
//! straight at this `annotator-core` and allows only the extension in
//! `~/Library/Application Support/com.nckrtl.annotator/chrome-bridge/extension`. Chrome derives
//! an unpacked extension's ID from its folder, so the folder never moves.
use crate::chrome_bridge::NATIVE_HOST_NAME;
use serde_json::{json, Value};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The built extension's files, embedded at compile time by `build.rs`. Empty in a debug
/// build made without `apps/chrome/dist/extension`.
#[allow(dead_code)] // `SOURCE` is for tests.
mod embedded {
    include!(concat!(env!("OUT_DIR"), "/chrome_extension.rs"));
}

/// Relative paths with `/` separators and the bytes of each file, sorted by path.
pub type Files = &'static [(&'static str, &'static [u8])];

/// The extension this build of `annotator-core` carries.
pub const EXTENSION: Files = embedded::FILES;

/// The folder `build.rs` embedded the extension from.
#[cfg(test)]
const EXTENSION_SOURCE: &str = embedded::SOURCE;

/// Files the former Node setup left in the folder.
const NODE_LEFTOVERS: [&str; 2] = ["bin", "companion"];

/// Why the last automatic update failed, until a setup or removal succeeds.
static LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);

pub struct Setup {
    pub home: PathBuf,
    /// The running `annotator-core`.
    pub helper: PathBuf,
    /// The built extension's files.
    pub bundled: Files,
}

impl Setup {
    pub fn current() -> Self {
        Self {
            home: crate::settings::home(),
            helper: std::env::current_exe()
                .and_then(std::fs::canonicalize)
                .unwrap_or_default(),
            bundled: EXTENSION,
        }
    }

    pub fn folder(&self) -> PathBuf {
        self.home
            .join("Library/Application Support/com.nckrtl.annotator/chrome-bridge")
    }

    pub fn extension(&self) -> PathBuf {
        self.folder().join("extension")
    }

    pub fn manifest(&self) -> PathBuf {
        self.home
            .join("Library/Application Support/Google/Chrome/NativeMessagingHosts")
            .join(format!("{NATIVE_HOST_NAME}.json"))
    }

    fn available(&self) -> bool {
        self.bundled
            .iter()
            .any(|(name, _)| *name == "manifest.json")
    }

    pub fn installed(&self) -> bool {
        self.manifest().exists()
    }

    fn expected_manifest(&self) -> Value {
        json!({
            "name": NATIVE_HOST_NAME,
            "description": "Annotator Chrome helper",
            "path": self.helper,
            "type": "stdio",
            "allowed_origins": [format!("chrome-extension://{}/", extension_id(&self.extension()))],
        })
    }

    /// The manifest points at this helper and this extension, and the folder holds exactly
    /// the embedded files.
    fn current_setup(&self) -> bool {
        let manifest = std::fs::read(self.manifest())
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
        manifest.as_ref() == Some(&self.expected_manifest())
            && same_tree(self.bundled, &self.extension())
            && NODE_LEFTOVERS
                .iter()
                .all(|name| !self.folder().join(name).exists())
    }

    pub fn status(&self) -> Value {
        let installed = self.installed();
        json!({
            "installed": installed,
            "available": self.available(),
            "current": installed && self.available() && self.current_setup(),
            "connected": installed && connected(&crate::surfaces::directory(&self.home)),
            "extensionPath": self.extension(),
            "extensionId": extension_id(&self.extension()),
            "error": LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        })
    }

    /// Writes the embedded extension into the folder and writes Chrome's manifest.
    pub fn install(&self) -> Result<(), String> {
        if !self.available() {
            return Err("This build of Annotator has no Chrome extension.".into());
        }
        if !self.helper.is_absolute() || !self.helper.is_file() {
            return Err("Could not find annotator-core in the app.".into());
        }
        let folder = self.folder();
        std::fs::create_dir_all(&folder)
            .map_err(|e| format!("Could not create {}: {e}", folder.display()))?;
        if !same_tree(self.bundled, &self.extension()) {
            replace_tree(self.bundled, &self.extension())?;
        }
        for name in NODE_LEFTOVERS {
            let _ = std::fs::remove_dir_all(folder.join(name));
        }
        let mut body = serde_json::to_vec_pretty(&self.expected_manifest()).unwrap();
        body.push(b'\n');
        write_atomic(&self.manifest(), &body, 0o644)?;
        *LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner()) = None;
        Ok(())
    }

    /// At launch: brings an existing setup up to date with this app. Never creates one.
    /// Returns whether it changed anything.
    pub fn refresh(&self) -> Result<bool, String> {
        if !self.installed() || !self.available() || self.current_setup() {
            return Ok(false);
        }
        self.install().map(|_| true).inspect_err(|error| {
            *LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner()) = Some(error.clone());
        })
    }

    /// Deletes Annotator's manifest, its folder and Chrome surface files. Leaves Chrome's
    /// profile and every other file alone. Returns the number of surface files removed.
    pub fn remove(&self) -> Result<usize, String> {
        let manifest = self.manifest();
        if manifest.exists() {
            std::fs::remove_file(&manifest)
                .map_err(|e| format!("Could not remove {}: {e}", manifest.display()))?;
        }
        let folder = self.folder();
        if folder.exists() {
            std::fs::remove_dir_all(&folder)
                .map_err(|e| format!("Could not remove {}: {e}", folder.display()))?;
        }
        *LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner()) = None;
        Ok(remove_chrome_surfaces(&crate::surfaces::directory(
            &self.home,
        )))
    }
}

/// Chromium's ID for an unpacked extension: SHA-256 of the folder's real path, first 16
/// bytes, each nibble mapped to `a`–`p`.
pub fn extension_id(folder: &Path) -> String {
    let path = std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_owned());
    let digest = ring::digest::digest(&ring::digest::SHA256, path.as_os_str().as_bytes());
    digest.as_ref()[..16]
        .iter()
        .flat_map(|byte| [byte >> 4, byte & 0x0f])
        .map(|nibble| (b'a' + nibble) as char)
        .collect()
}

/// Whether this app's Chrome helper wrote the file. Current helpers mark `control.owner`.
/// A file of the former Node helper has no mark. It counts only with that helper's exact
/// shape, and only while its PID is a browser or no longer runs. Files of other apps that
/// use the same surface contract never count.
fn helper_file(path: &Path, file: &Value) -> bool {
    let Some(pid) = file["pid"]
        .as_u64()
        .filter(|p| (1..=i32::MAX as u64).contains(p))
    else {
        return false;
    };
    if path.file_stem().and_then(|s| s.to_str()) != Some(pid.to_string().as_str()) {
        return false;
    }
    if file["control"]["owner"] == NATIVE_HOST_NAME {
        return true;
    }
    node_helper_shape(file)
        && (!crate::surfaces::process_exists(pid as i32)
            || crate::chrome_bridge::process_path(pid as u32)
                .is_some_and(|path| crate::chrome_bridge::is_browser(&path)))
}

/// Exactly what the former Node helper wrote: a control with its five fields on one
/// loopback port, and only that session's `chrome-` surfaces on the same port.
fn node_helper_shape(file: &Value) -> bool {
    let control = &file["control"];
    let fields = [
        "sessionId",
        "activateUrl",
        "deactivateUrl",
        "token",
        "surfaceKind",
    ];
    let exact = control
        .as_object()
        .is_some_and(|c| c.len() == fields.len() && fields.iter().all(|f| c.contains_key(*f)));
    let session = control["sessionId"].as_str().filter(|s| !s.is_empty());
    let port = control["activateUrl"]
        .as_str()
        .and_then(|url| url.strip_prefix("http://127.0.0.1:"))
        .and_then(|rest| rest.strip_suffix("/capture/activate"))
        .filter(|port| port.parse::<u16>().is_ok());
    let (true, Some(session), Some(port), Some(surfaces)) =
        (exact, session, port, file["surfaces"].as_array())
    else {
        return false;
    };
    control["surfaceKind"] == "browser"
        && control["deactivateUrl"] == format!("http://127.0.0.1:{port}/capture/deactivate")
        && surfaces.iter().all(|surface| {
            surface["id"]
                .as_str()
                .is_some_and(|id| id.starts_with(crate::chrome_bridge::SURFACE_ID_PREFIX))
                && surface["hitTestUrl"] == format!("http://127.0.0.1:{port}/hit-test")
                && surface["sessionId"] == session
                && surface["surfaceKind"] == "browser"
        })
}

fn surface_files(dir: &Path) -> Vec<(PathBuf, Value)> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension().is_some_and(|e| e == "json")
                && path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        })
        .filter_map(|path| {
            let file = serde_json::from_slice::<Value>(&std::fs::read(&path).ok()?).ok()?;
            Some((path, file))
        })
        .collect()
}

/// A running Chrome helper has published its surface file.
fn connected(dir: &Path) -> bool {
    surface_files(dir).iter().any(|(path, file)| {
        helper_file(path, file)
            && file["pid"]
                .as_i64()
                .is_some_and(|pid| crate::surfaces::process_exists(pid as i32))
    })
}

fn remove_chrome_surfaces(dir: &Path) -> usize {
    surface_files(dir)
        .into_iter()
        .filter(|(path, file)| helper_file(path, file) && std::fs::remove_file(path).is_ok())
        .count()
}

/// The folder holds exactly these files, byte for byte, and nothing else. Symlinks never
/// match.
fn same_tree(expected: Files, folder: &Path) -> bool {
    let Some(found) = files(folder) else {
        return false;
    };
    let mut expected: Vec<_> = expected
        .iter()
        .map(|(name, body)| (Path::new(name), body))
        .collect();
    expected.sort();
    found.len() == expected.len()
        && found.iter().zip(expected).all(|(rel, (name, body))| {
            rel == name && std::fs::read(folder.join(rel)).is_ok_and(|bytes| bytes == *body)
        })
}

/// Relative paths of the regular files under `root`, sorted. `None` for a missing folder
/// or any entry that is neither a folder nor a regular file.
fn files(root: &Path) -> Option<Vec<PathBuf>> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<PathBuf>) -> Option<()> {
        for entry in std::fs::read_dir(dir).ok()? {
            let entry = entry.ok()?;
            let kind = entry.file_type().ok()?;
            if kind.is_dir() {
                walk(root, &entry.path(), out)?;
            } else if kind.is_file() {
                out.push(entry.path().strip_prefix(root).ok()?.to_owned());
            } else {
                return None;
            }
        }
        Some(())
    }
    if !std::fs::symlink_metadata(root).ok()?.is_dir() {
        return None;
    }
    let mut out = Vec::new();
    walk(root, root, &mut out)?;
    out.sort();
    Some(out)
}

/// Writes the files into a new folder `to`: folders 0755, files 0644.
fn write_tree(files: Files, to: &Path) -> std::io::Result<()> {
    let folder = |path: &Path| -> std::io::Result<()> {
        std::fs::create_dir_all(path)?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
    };
    folder(to)?;
    for (name, body) in files {
        let rel = Path::new(name);
        if !rel
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
        {
            return Err(std::io::Error::other(format!("unsafe file name {name}")));
        }
        let parents: Vec<_> = rel.ancestors().skip(1).collect();
        for dir in parents.into_iter().rev().skip(1) {
            folder(&to.join(dir))?;
        }
        let target = to.join(rel);
        let mut handle = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o644)
            .open(&target)?;
        handle.set_permissions(std::fs::Permissions::from_mode(0o644))?;
        std::io::Write::write_all(&mut handle, body)?;
    }
    Ok(())
}

/// Writes the files beside `to`, then swaps them in. The path stays the same, so the ID does
/// too. On failure `to` keeps its old files, or stays absent.
fn replace_tree(from: Files, to: &Path) -> Result<(), String> {
    let parent = to.parent().ok_or("Missing extension folder")?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let fresh = parent.join(format!(".extension-new-{id}"));
    let old = parent.join(format!(".extension-old-{id}"));
    let fail = |e: std::io::Error| format!("Could not update {}: {e}", to.display());
    if let Err(error) = write_tree(from, &fresh) {
        let _ = std::fs::remove_dir_all(&fresh);
        return Err(fail(error));
    }
    let had_old = std::fs::symlink_metadata(to).is_ok();
    if had_old {
        if let Err(error) = std::fs::rename(to, &old) {
            let _ = std::fs::remove_dir_all(&fresh);
            return Err(fail(error));
        }
    }
    if let Err(error) = std::fs::rename(&fresh, to) {
        if had_old {
            let _ = std::fs::rename(&old, to);
        }
        let _ = std::fs::remove_dir_all(&fresh);
        return Err(fail(error));
    }
    if had_old {
        let _ = std::fs::remove_dir_all(&old).or_else(|_| std::fs::remove_file(&old));
    }
    Ok(())
}

fn write_atomic(file: &Path, body: &[u8], mode: u32) -> Result<(), String> {
    let folder = file.parent().ok_or("Missing manifest folder")?;
    let fail = |e: std::io::Error| format!("Could not write {}: {e}", file.display());
    std::fs::create_dir_all(folder).map_err(fail)?;
    let temporary = folder.join(format!(".{}.tmp", uuid::Uuid::new_v4().simple()));
    let write = || -> std::io::Result<()> {
        let mut handle = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&temporary)?;
        handle.set_permissions(std::fs::Permissions::from_mode(mode))?;
        std::io::Write::write_all(&mut handle, body)?;
        handle.sync_all()?;
        std::fs::rename(&temporary, file)
    };
    write().map_err(|e| {
        let _ = std::fs::remove_file(&temporary);
        fail(e)
    })
}

#[cfg(test)]
mod tests;
