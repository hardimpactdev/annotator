//! Private capture files and atomic journal writes. The legacy pending folder
//! is read only during migration. The failed folder remains available in Settings.

use crate::annotations::is_valid_id;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

#[derive(Clone)]
pub struct PendingStore {
    pub root: PathBuf,
}

impl PendingStore {
    /// `~/Library/Application Support/Annotator`, as the Swift app used.
    pub fn standard() -> PendingStore {
        PendingStore { root: crate::settings::home().join("Library/Application Support/Annotator") }
    }

    fn pending_directory(&self) -> PathBuf {
        self.root.join("pending")
    }

    pub fn failed_directory(&self) -> PathBuf {
        self.root.join("failed")
    }

    /// Only ids in the server's grammar become file names. The folder is 0700, the file 0600.
    pub fn save(&self, id: &str, body: &[u8]) -> Result<(), String> {
        if !is_valid_id(id) {
            return Err(format!("Not an annotation id: {id}"));
        }
        let folder = self.pending_directory();
        durable_write(&folder.join(format!("{id}.json")), body)
    }

    pub fn read(&self, id: &str) -> Result<Vec<u8>, String> {
        if !is_valid_id(id) {
            return Err("Invalid capture id.".into());
        }
        std::fs::read(self.pending_directory().join(format!("{id}.json"))).map_err(|e| e.to_string())
    }

    pub fn remove(&self, id: &str) {
        if is_valid_id(id) {
            let _ = std::fs::remove_file(self.pending_directory().join(format!("{id}.json")));
        }
    }

    /// Pending records, oldest first.
    pub fn pending(&self) -> Vec<(String, Vec<u8>)> {
        records(&self.pending_directory())
    }

    #[cfg(test)]
    pub fn pending_count(&self) -> usize {
        file_count(&self.pending_directory())
    }

    pub fn failed_count(&self) -> usize {
        file_count(&self.failed_directory())
    }
}

/// A capture is acknowledged only after both the file and directory entry are durable.
pub fn durable_write(file: &Path, body: &[u8]) -> Result<(), String> {
    let folder = file.parent().ok_or("Missing storage directory")?;
    private_folder(folder)?;
    let temporary = folder.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let write = || -> std::io::Result<()> {
        let mut handle = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temporary)?;
        std::io::Write::write_all(&mut handle, body)?;
        handle.sync_all()?;
        std::fs::rename(&temporary, file)?;
        std::fs::File::open(folder)?.sync_all()
    };
    write().map_err(|e| {
        let _ = std::fs::remove_file(&temporary);
        format!("Could not save {}: {e}", file.display())
    })
}

/// Creates the folder, and any missing parents, readable only by the user.
fn private_folder(folder: &Path) -> Result<(), String> {
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(folder)
        .map_err(|e| format!("Could not create {}: {e}", folder.display()))
}

/// Counts the records without reading them: each one holds a screenshot.
fn file_count(folder: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(folder) else { return 0 };
    entries.filter_map(Result::ok).filter(|entry| entry.path().extension().is_some_and(|e| e == "json")).count()
}

fn records(folder: &Path) -> Vec<(String, Vec<u8>)> {
    let Ok(entries) = std::fs::read_dir(folder) else { return Vec::new() };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|e| e == "json"))
        .map(|path| {
            let created = std::fs::metadata(&path).and_then(|m| m.created()).unwrap_or(std::time::UNIX_EPOCH);
            (created, path)
        })
        .collect();
    files.sort_by_key(|(created, _)| *created);
    files
        .into_iter()
        .filter_map(|(_, path)| {
            let id = path.file_stem()?.to_string_lossy().into_owned();
            std::fs::read(&path).ok().map(|body| (id, body))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::temp_dir;

    fn store() -> PendingStore {
        PendingStore { root: temp_dir("annotator-tests") }
    }

    #[test]
    fn save_list_remove() {
        let store = store();
        store.save("a", b"1").unwrap();
        store.save("b", b"2").unwrap();
        let mut ids: Vec<String> = store.pending().into_iter().map(|(id, _)| id).collect();
        ids.sort();
        assert_eq!(ids, ["a", "b"]);
        let mode = |path: PathBuf| {
            std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(path).unwrap().permissions()) & 0o777
        };
        assert_eq!(mode(store.root.join("pending/a.json")), 0o600);
        assert_eq!(mode(store.root.join("pending")), 0o700);
        assert_eq!(store.pending_count(), 2);
        store.remove("a");
        assert_eq!(store.pending().into_iter().map(|(id, _)| id).collect::<Vec<_>>(), ["b"]);
        store.remove("b");
        assert_eq!(store.pending_count(), 0);
    }

    #[test]
    fn rejects_ids_that_are_not_file_names() {
        let store = store();
        assert!(store.save("../secret", b"").is_err());
        assert_eq!(store.pending_count(), 0);
        assert!(!store.root.join("secret.json").exists());
    }
}
