//! The shared directory format. Only the server's blocking worker touches these files.
use crate::annotations::is_valid_id;
use crate::pending::durable_write;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Result, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, TryLockError};
use std::time::{Duration, Instant};

const MAX: i64 = 9_007_199_254_740_991;
const FOLDERS: [&str; 3] = ["todo", "in-progress", "done"];

pub fn status(value: &Value) -> Option<&'static str> {
    Some(match value.as_str()? {
        "pending" | "todo" => "todo",
        "in_progress" => "in_progress",
        "resolved" | "done" => "done",
        "cancelled" => "cancelled",
        _ => return None,
    })
}

fn folder(state: &str) -> &'static str {
    match state {
        "todo" => "todo",
        "in_progress" => "in-progress",
        _ => "done",
    }
}

fn integer(value: &Value) -> Option<i64> {
    value.as_i64().filter(|n| (-MAX..=MAX).contains(n))
}

fn valid(record: &Value) -> bool {
    record["id"].as_str().is_some_and(is_valid_id) && record["comment"].is_string()
}

fn read(file: &Path) -> Result<Value> {
    serde_json::from_slice(&fs::read(file)?)
        .map_err(|_| io::Error::other(format!("Invalid JSON in {}", file.display())))
}

// Every file change and every held lock goes through this gate. At exit,
// `abandon` closes it, so no change can start after the lock file is gone.
struct Gate {
    closed: bool,
    locks: Vec<(PathBuf, u64)>,
}

static GATE: Mutex<Gate> = Mutex::new(Gate {
    closed: false,
    locks: Vec::new(),
});

fn gate() -> std::sync::MutexGuard<'static, Gate> {
    GATE.lock().unwrap_or_else(|e| e.into_inner())
}

fn mutate<T>(change: impl FnOnce() -> Result<T>) -> Result<T> {
    let gate = gate();
    if gate.closed {
        return Err(io::Error::other("Annotator is quitting."));
    }
    let result = change();
    drop(gate);
    result
}

/// Removes the lock files this process owns, unless a file change is still
/// running after `wait`. A lock left behind is stale after exit and recovers.
pub fn abandon(wait: Duration) {
    let deadline = Instant::now() + wait;
    let mut gate = loop {
        match GATE.try_lock() {
            Ok(gate) => break gate,
            Err(TryLockError::Poisoned(e)) => break e.into_inner(),
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(TryLockError::WouldBlock) => return,
        }
    };
    gate.closed = true;
    for (path, ino) in gate.locks.drain(..) {
        if fs::metadata(&path).is_ok_and(|m| m.ino() == ino) {
            let _ = fs::remove_file(path);
        }
    }
}

fn save(file: &Path, data: &[u8]) -> Result<()> {
    mutate(|| durable_write(file, data).map_err(io::Error::other))
}

fn remove(file: &Path) -> Result<()> {
    mutate(|| fs::remove_file(file))
}

struct Lock(PathBuf, File);

impl Lock {
    fn acquire(path: PathBuf) -> Result<Self> {
        let mut gate = gate();
        if gate.closed {
            return Err(io::Error::other("Annotator is quitting."));
        }
        // Build the Lock only after every fallible step. Its Drop takes the
        // gate, which this function still holds.
        let (file, ino) = Self::create(&path)?;
        gate.locks.push((path.clone(), ino));
        drop(gate);
        Ok(Self(path, file))
    }

    fn create(path: &Path) -> Result<(File, u64)> {
        let busy =
            || io::Error::other("This annotation store is already served by another process.");
        if path.try_exists()? {
            let file = File::open(path)?;
            file.try_lock().map_err(|_| busy())?;
            let pid = fs::read_to_string(path)?
                .trim()
                .parse::<i32>()
                .ok()
                .filter(|p| *p > 0)
                .ok_or_else(|| io::Error::other("Invalid store lock"))?;
            let metadata = file.metadata()?;
            if crate::local_server::may_own_store(pid, metadata.modified()?)
                || metadata.ino() != fs::metadata(path)?.ino()
            {
                return Err(busy());
            }
            fs::remove_file(path)?;
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
        let result = (|| {
            let ino = file.metadata()?.ino();
            file.try_lock().map_err(|_| busy())?;
            #[cfg(test)]
            if tests::FAIL_PID_WRITE.with(std::cell::Cell::get) {
                return Err(io::Error::other("Injected PID write failure"));
            }
            write!(file, "{}", std::process::id())?;
            if fs::metadata(path)?.ino() != ino {
                return Err(busy());
            }
            Ok(ino)
        })();
        if result.is_err() {
            // Remove our own partial file, so it cannot block the next start
            // as an invalid lock. Never remove a file another process made.
            let own = file
                .metadata()
                .ok()
                .zip(fs::metadata(path).ok())
                .is_some_and(|(a, b)| a.ino() == b.ino());
            if own {
                let _ = fs::remove_file(path);
            }
        }
        result.map(|ino| (file, ino))
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        let mut gate = gate();
        gate.locks.retain(|(path, _)| *path != self.0);
        if let (Ok(a), Ok(b)) = (self.1.metadata(), fs::metadata(&self.0)) {
            if a.ino() == b.ino() {
                let _ = fs::remove_file(&self.0);
            }
        }
    }
}

pub struct Store {
    pub path: PathBuf,
    _lock: Lock,
    pub last_number: i64,
    pub deleted: Vec<String>,
    unreadable: HashSet<String>,
    known: HashSet<String>,
    pub revision: i64,
    pub changes: u64,
}

fn suffix(path: &Path, extension: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(extension);
    name.into()
}

impl Store {
    pub fn open(mut path: PathBuf) -> Result<Self> {
        let mut legacy = path.join("annotations.json");
        if path.is_file() || (!path.try_exists()? && suffix(&path, ".legacy").try_exists()?) {
            legacy = path.clone();
            path = if path.file_name().is_some_and(|n| n == "annotations.json") {
                path.parent().unwrap().to_owned()
            } else {
                suffix(&path, ".d")
            };
        }
        fs::create_dir_all(&path)?;
        let lock = Lock::acquire(path.join(".server.pid"))?;
        for name in FOLDERS {
            fs::create_dir_all(path.join(name))?;
        }
        let file = path.join(".deleted.json");
        let deleted: Vec<String> = if file.try_exists()? {
            serde_json::from_value(read(&file)?)
                .ok()
                .filter(|ids: &Vec<String>| ids.iter().all(|id| is_valid_id(id)))
                .ok_or_else(|| io::Error::other("Invalid deleted annotation records"))?
        } else {
            vec![]
        };
        let file = path.join(".sequence");
        let last_number = if file.try_exists()? {
            fs::read_to_string(file)?
                .trim()
                .parse::<i64>()
                .ok()
                .filter(|n| (0..=MAX).contains(n))
                .ok_or_else(|| io::Error::other("Invalid annotation sequence"))?
        } else {
            0
        };
        let mut store = Store {
            path,
            _lock: lock,
            deleted,
            last_number,
            known: HashSet::new(),
            unreadable: HashSet::new(),
            revision: 0,
            changes: 0,
        };
        store.recover()?;
        if legacy.try_exists()? {
            let records = read(&legacy)?;
            let records = records
                .as_array()
                .filter(|items| {
                    items
                        .iter()
                        .all(|a| valid(a) && status(&a["status"]).is_some())
                })
                .ok_or_else(|| io::Error::other("Invalid legacy annotation store"))?;
            for item in records {
                let id = item["id"].as_str().unwrap();
                if store.deleted.iter().any(|d| d == id) || store.exists(id)? {
                    continue;
                }
                let mut a = item.clone();
                a["status"] = json!(status(&a["status"]).unwrap());
                a["revision"] = json!(integer(&a["revision"]).unwrap_or(1));
                store.write(&a)?;
            }
            let backup = suffix(&legacy, ".legacy");
            if backup.try_exists()? {
                return Err(io::Error::other(
                    "A legacy annotation backup already exists.",
                ));
            }
            mutate(|| fs::rename(legacy, backup))?;
        }
        store.list()?;
        Ok(store)
    }

    pub fn exists(&self, id: &str) -> Result<bool> {
        for name in FOLDERS {
            if self
                .path
                .join(name)
                .join(format!("{id}.json"))
                .try_exists()?
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn file(&self, state: &str, id: &str) -> PathBuf {
        self.path.join(folder(state)).join(format!("{id}.json"))
    }

    fn recover(&mut self) -> Result<()> {
        let journal = self.path.join(".transition.json");
        if !journal.try_exists()? {
            return Ok(());
        }
        let entry = read(&journal)?;
        let a = &entry["annotation"];
        let (Some(from), Some(to)) = (status(&entry["from"]), status(&a["status"])) else {
            return Err(io::Error::other("Invalid annotation transition journal"));
        };
        if !valid(a) || integer(&a["revision"]).is_none() {
            return Err(io::Error::other("Invalid annotation transition journal"));
        }
        let id = a["id"].as_str().unwrap();
        let source = self.file(from, id);
        let target = self.file(to, id);
        // Keep the journal and both files for repair if either copy is corrupt.
        for path in [&source, &target] {
            if path.try_exists()? {
                let old = read(path)?;
                if !valid(&old) || old["id"] != id || integer(&old["revision"]).is_none() {
                    return Err(io::Error::other("Invalid record in annotation transition"));
                }
            }
        }
        self.write(a)?;
        if source != target && source.try_exists()? {
            remove(&source)?;
        }
        remove(&journal)
    }

    pub fn list(&mut self) -> Result<Vec<Value>> {
        self.recover()?;
        let mut items = Vec::new();
        let mut seen = HashSet::new();
        let mut bad = HashSet::new();
        let deleted: HashSet<_> = self.deleted.iter().cloned().collect();
        for name in FOLDERS {
            for entry in fs::read_dir(self.path.join(name))? {
                let path = entry?.path();
                if path.extension().is_none_or(|e| e != "json") {
                    continue;
                }
                let id = path.file_stem().unwrap().to_string_lossy().into_owned();
                let Ok(mut a) = read(&path).and_then(|a| {
                    if valid(&a)
                        && a["id"] == id
                        && integer(&a["revision"]).is_some()
                        && !seen.contains(&id)
                    {
                        Ok(a)
                    } else {
                        Err(io::Error::other("Invalid annotation"))
                    }
                }) else {
                    if !self.unreadable.contains(&id) {
                        crate::log("Could not read an annotation file. Kept it for repair.");
                    }
                    bad.insert(id);
                    continue;
                };
                if deleted.contains(&id) {
                    remove(&path)?;
                    continue;
                }
                seen.insert(id);
                let state = match name {
                    "todo" => "todo",
                    "in-progress" => "in_progress",
                    _ if a["status"] == "cancelled" => "cancelled",
                    _ => "done",
                };
                if a["status"] != state {
                    a["status"] = json!(state);
                    a["revision"] = json!(integer(&a["revision"]).unwrap() + 1);
                    self.write(&a)?;
                }
                items.push(a);
            }
        }
        // Only a previously readable record can become a tombstone. An editor
        // may move a broken file aside while repairing it.
        self.unreadable = bad;
        let missing: Vec<_> = self
            .known
            .difference(&seen)
            .filter(|id| !self.unreadable.contains(*id))
            .cloned()
            .collect();
        self.remember(&missing)?;
        self.known = seen;
        let time = |a: &Value| {
            a["createdAt"]
                .as_i64()
                .or_else(|| a["timestamp"].as_i64())
                .unwrap_or(0)
        };
        items.sort_by(|a, b| {
            time(a)
                .cmp(&time(b))
                .then_with(|| a["id"].as_str().cmp(&b["id"].as_str()))
        });
        self.revision = items
            .iter()
            .filter_map(|a| integer(&a["revision"]))
            .max()
            .unwrap_or(0)
            .max(0);
        let number = |a: &Value| integer(&a["number"]).filter(|n| *n > 0);
        if let Some(max) = items.iter().filter_map(number).max() {
            self.save_number(max)?;
        }
        let mut numbers = HashSet::new();
        for a in &mut items {
            if number(a).is_none_or(|n| !numbers.insert(n)) {
                a["number"] = json!(self.next_number()?);
                self.write(a)?;
            }
        }
        Ok(items)
    }

    fn save_number(&mut self, n: i64) -> Result<()> {
        if n > MAX {
            return Err(io::Error::other("Annotation sequence exhausted"));
        }
        if n > self.last_number {
            save(&self.path.join(".sequence"), n.to_string().as_bytes())?;
            self.last_number = n;
        }
        Ok(())
    }

    pub fn next_number(&mut self) -> Result<i64> {
        self.save_number(self.last_number + 1)?;
        Ok(self.last_number)
    }

    fn remember(&mut self, ids: &[String]) -> Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let mut deleted = self.deleted.clone();
        deleted.extend(ids.iter().filter(|id| !self.deleted.contains(id)).cloned());
        save(
            &self.path.join(".deleted.json"),
            &serde_json::to_vec(&deleted)?,
        )?;
        self.deleted = deleted;
        Ok(())
    }

    pub fn remove(&mut self, records: Vec<Value>) -> Result<Vec<String>> {
        let ids: Vec<_> = records
            .iter()
            .map(|a| a["id"].as_str().unwrap().to_owned())
            .collect();
        for id in &ids {
            self.ensure_readable(id)?;
        }
        self.remember(&ids)?;
        for (a, id) in records.iter().zip(&ids) {
            remove(&self.file(a["status"].as_str().unwrap(), id))?;
            self.known.remove(id);
        }
        self.changes += 1;
        Ok(ids)
    }

    fn ensure_readable(&self, id: &str) -> Result<()> {
        if self.unreadable.contains(id) {
            return Err(io::Error::other(
                "Repair the unreadable annotation file first.",
            ));
        }
        Ok(())
    }

    fn write(&mut self, a: &Value) -> Result<()> {
        let id = a["id"].as_str().unwrap();
        save(
            &self.file(status(&a["status"]).unwrap(), id),
            &serde_json::to_vec_pretty(a)?,
        )?;
        self.known.insert(id.to_owned());
        self.changes += 1;
        Ok(())
    }

    pub fn commit(&mut self, from: &str, mut a: Value) -> Result<Value> {
        self.ensure_readable(a["id"].as_str().unwrap())?;
        if self.revision >= MAX {
            return Err(io::Error::other("Annotation revision exhausted"));
        }
        a["revision"] = json!(self.revision + 1);
        if folder(from) == folder(a["status"].as_str().unwrap()) {
            self.write(&a)?;
        } else {
            let entry = json!({"from":from,"annotation":a});
            save(
                &self.path.join(".transition.json"),
                &serde_json::to_vec(&entry)?,
            )?;
            self.recover()?;
        }
        Ok(a)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::temp_dir;

    thread_local! {
        pub(super) static FAIL_PID_WRITE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }

    #[test]
    fn failed_pid_write_returns_and_a_retry_opens() {
        let path = temp_dir("pid-write");
        let target = path.clone();
        let (done, result) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            FAIL_PID_WRITE.with(|fail| fail.set(true));
            let _ = done.send(Store::open(target).map(drop));
        });
        let error = result
            .recv_timeout(Duration::from_secs(5))
            .expect("open must not hang")
            .unwrap_err();
        assert!(error.to_string().contains("Injected"), "{error}");
        assert!(!path.join(".server.pid").exists());
        let store = Store::open(path.clone()).unwrap();
        assert_eq!(
            fs::read_to_string(path.join(".server.pid")).unwrap(),
            std::process::id().to_string()
        );
        drop(store);
        assert!(!path.join(".server.pid").exists());
        fs::remove_dir_all(path).unwrap();
    }

    #[test]
    fn rolls_forward_an_interrupted_release_and_preserves_numbers() {
        let path = temp_dir("transition");
        drop(Store::open(path.clone()).unwrap());
        fs::write(path.join(".sequence"), "81").unwrap();
        fs::write(path.join(".deleted.json"), br#"["removed"]"#).unwrap();
        let claimed = json!({"id":"pin","comment":"Fixture","number":42,"status":"in_progress","claimedBy":"a","revision":4});
        fs::write(path.join("in-progress/pin.json"), claimed.to_string()).unwrap();
        let released = json!({"id":"pin","comment":"Fixture","number":42,"status":"todo","question":true,
            "summary":"Which one?","revision":5,"unknown":{"value":[1,true]}});
        fs::write(
            path.join(".transition.json"),
            json!({"from":"in_progress","annotation":released}).to_string(),
        )
        .unwrap();
        let mut store = Store::open(path.clone()).unwrap();
        assert_eq!(store.list().unwrap(), [released]);
        assert!(!path.join("in-progress/pin.json").exists());
        assert!(!path.join(".transition.json").exists());
        assert_eq!(store.next_number().unwrap(), 82);
        assert_eq!(store.deleted, ["removed"]);
        drop(store);
        assert!(!path.join(".server.pid").exists());
        fs::remove_dir_all(path).unwrap();
    }

    #[test]
    fn unreadable_is_never_deleted_or_overwritten() {
        let path = temp_dir("unreadable");
        let mut store = Store::open(path.clone()).unwrap();
        let a = json!({"id":"a","comment":"Fixture","status":"todo","revision":2});
        store.write(&a).unwrap();
        let file = path.join("todo/a.json");
        fs::write(&file, "{").unwrap();
        assert!(store.list().unwrap().is_empty());
        assert!(store.commit("todo", a.clone()).is_err());
        assert!(store.deleted.is_empty());
        assert_eq!(fs::read_to_string(&file).unwrap(), "{");
        fs::remove_file(&file).unwrap();
        assert!(store.list().unwrap().is_empty());
        assert!(store.deleted.is_empty());
        fs::write(file, a.to_string()).unwrap();
        assert_eq!(store.list().unwrap()[0]["number"], 1);
        drop(store);
        fs::remove_dir_all(path).unwrap();
    }

    #[test]
    fn legacy_migration_handles_duplicate_numbers_and_manual_moves() {
        let root = temp_dir("legacy-store");
        fs::create_dir_all(&root).unwrap();
        let file = root.join("pins.json");
        let data = json!([
            {"id":"a","number":7,"comment":"One","status":"pending","extra":42},
            {"id":"b","number":7,"comment":"Two","status":"resolved"}
        ]);
        fs::write(&file, data.to_string()).unwrap();
        let mut store = Store::open(file.clone()).unwrap();
        let records = store.list().unwrap();
        assert_eq!(records[0]["number"], 7);
        assert_eq!(records[1]["number"], 8);
        assert_eq!(records[1]["status"], "done");
        assert_eq!(read(&root.join("pins.json.legacy")).unwrap(), data);
        fs::rename(
            store.path.join("todo/a.json"),
            store.path.join("in-progress/a.json"),
        )
        .unwrap();
        drop(store);
        let mut reopened = Store::open(file).unwrap();
        let records = reopened.list().unwrap();
        assert_eq!(records[0]["extra"], 42);
        assert_eq!(records[0]["status"], "in_progress");
        assert_eq!(records[0]["revision"], 2);
        drop(reopened);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn live_lock_blocks_and_stale_lock_recovers() {
        let path = temp_dir("lock");
        fs::create_dir_all(&path).unwrap();
        let lock = path.join(".server.pid");
        fs::write(&lock, std::process::id().to_string()).unwrap();
        assert!(Store::open(path.clone()).is_err());
        assert!(lock.exists());
        fs::write(&lock, "1").unwrap();
        let store = Store::open(path.clone()).unwrap();
        assert_eq!(
            fs::read_to_string(&lock).unwrap(),
            std::process::id().to_string()
        );
        assert!(Store::open(path.clone()).is_err());
        drop(store);
        assert!(!lock.exists());
        fs::remove_dir_all(path).unwrap();
    }

    // `abandon` closes a process-wide gate, so it runs in a child test process.
    #[test]
    fn exit_cleanup_waits_for_a_write_then_removes_the_lock() {
        if let Ok(path) = std::env::var("ANNOTATOR_ABANDON_STORE") {
            let store = Store::open(PathBuf::from(path)).unwrap();
            let lock = store.path.join(".server.pid");
            let writer = std::thread::spawn(|| {
                mutate(|| {
                    std::thread::sleep(Duration::from_millis(300));
                    Ok(())
                })
            });
            std::thread::sleep(Duration::from_millis(50));
            abandon(Duration::from_secs(2));
            assert!(writer.join().unwrap().is_ok());
            assert!(!lock.exists());
            assert!(save(&store.path.join(".sequence"), b"9").is_err());
            std::mem::forget(store);
            std::process::exit(0);
        }
        let path = temp_dir("abandon");
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "annotation_store::tests::exit_cleanup_waits_for_a_write_then_removes_the_lock",
                "--nocapture",
            ])
            .env("ANNOTATOR_ABANDON_STORE", &path)
            .status()
            .unwrap();
        assert!(status.success());
        assert!(!path.join(".server.pid").exists());
        assert!(!path.join(".sequence").exists());
        let store = Store::open(path.clone()).unwrap();
        drop(store);
        fs::remove_dir_all(path).unwrap();
    }
}
