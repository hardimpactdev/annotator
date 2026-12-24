//! Writes `~/.annotator/surfaces/<chromePid>.json` for one helper session.
//! See `apps/mac/docs/surfaces.md` for the format.
use serde_json::{json, Value};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

/// `ANNOTATOR_SURFACES_DIR`, or `~/.annotator/surfaces`.
pub fn directory() -> PathBuf {
    match std::env::var_os("ANNOTATOR_SURFACES_DIR").filter(|v| !v.is_empty()) {
        Some(dir) => PathBuf::from(dir),
        None => crate::surfaces::directory(&crate::settings::home()),
    }
}

pub struct SurfaceFile {
    pub path: PathBuf,
    /// Test faults: fail idle or active writes like a full disk.
    #[cfg(test)]
    pub fail_idle: std::sync::atomic::AtomicBool,
    #[cfg(test)]
    pub fail_active: std::sync::atomic::AtomicBool,
    directory: PathBuf,
    chrome_pid: u32,
    session_id: String,
}

impl SurfaceFile {
    pub fn new(directory: &Path, chrome_pid: u32, session_id: &str) -> Self {
        Self {
            path: directory.join(format!("{chrome_pid}.json")),
            #[cfg(test)]
            fail_idle: Default::default(),
            #[cfg(test)]
            fail_active: Default::default(),
            directory: directory.to_owned(),
            chrome_pid,
            session_id: session_id.to_owned(),
        }
    }

    /// The idle file: no surfaces, only the local capture control.
    pub fn write_idle(&self, control: &Value) -> std::io::Result<()> {
        #[cfg(test)]
        if self.fail_idle.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(std::io::Error::other("No space left on device (test)"));
        }
        self.write(json!({"pid": self.chrome_pid, "surfaces": [], "control": control}))
    }

    pub fn write_active(&self, surface: Value, control: &Value) -> std::io::Result<()> {
        #[cfg(test)]
        if self.fail_active.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(std::io::Error::other("No space left on device (test)"));
        }
        self.write(json!({"pid": self.chrome_pid, "surfaces": [surface], "control": control}))
    }

    fn write(&self, payload: Value) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.directory)?;
        let _ = std::fs::set_permissions(&self.directory, std::fs::Permissions::from_mode(0o700));
        let tmp = self.directory.join(format!(
            ".{}.{}.tmp",
            self.chrome_pid,
            uuid::Uuid::new_v4().simple()
        ));
        let result = (|| {
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)?;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            file.write_all(&serde_json::to_vec(&payload)?)?;
            drop(file);
            std::fs::rename(&tmp, &self.path)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        result
    }

    /// Removes the file only while it still belongs to this session, so it never
    /// deletes the file of a newer helper for the same Chrome.
    pub fn clear(&self) -> bool {
        let Ok(bytes) = std::fs::read(&self.path) else {
            return false;
        };
        let Ok(file) = serde_json::from_slice::<Value>(&bytes) else {
            return false;
        };
        let ours = |v: &Value| v["sessionId"].as_str() == Some(self.session_id.as_str());
        let by_surface = file["surfaces"]
            .as_array()
            .is_some_and(|s| s.iter().any(ours));
        let owned = file["pid"].as_u64() == Some(self.chrome_pid as u64)
            && (by_surface || ours(&file["control"]));
        owned && std::fs::remove_file(&self.path).is_ok()
    }
}
