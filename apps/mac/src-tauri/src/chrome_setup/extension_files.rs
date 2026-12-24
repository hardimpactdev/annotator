//! Which files of `apps/chrome/dist/extension` the build embeds. `build.rs` and the tests
//! share this file, so both decide the same way whether the extension is complete.
//! `apps/mac/scripts/check-bundle.sh` applies the same rule.
use std::path::Path;

/// Files a built Chrome extension must have. `apps/chrome/scripts/build.mjs` writes them.
pub const EXTENSION_FILES: [&str; 9] = [
    "manifest.json",
    "background.js",
    "popup.html",
    "popup.js",
    "popup.css",
    "icons/icon-16.png",
    "icons/icon-32.png",
    "icons/icon-48.png",
    "icons/icon-128.png",
];

/// Relative paths of every regular file under `root`, sorted, with `/` separators. Fails
/// when the folder is missing, a required file is missing, or an entry is a symlink or
/// another special file.
pub fn extension_files(root: &Path) -> Result<Vec<String>, String> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) -> Result<(), String> {
        let entries = std::fs::read_dir(dir).map_err(|e| format!("{} {e}", dir.display()))?;
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            if kind.is_dir() {
                walk(root, &path, out)?;
            } else if kind.is_file() {
                let rel = path.strip_prefix(root).unwrap();
                let rel = rel
                    .to_str()
                    .ok_or_else(|| format!("{} has a non-UTF-8 name", path.display()))?;
                out.push(rel.to_owned());
            } else {
                return Err(format!("{} is not a regular file", path.display()));
            }
        }
        Ok(())
    }
    if !root.is_dir() {
        return Err(format!("{} is missing", root.display()));
    }
    let mut files = Vec::new();
    walk(root, root, &mut files)?;
    files.sort();
    let missing: Vec<_> = EXTENSION_FILES
        .iter()
        .filter(|name| !files.iter().any(|file| file == *name))
        .collect();
    if !missing.is_empty() {
        return Err(format!(
            "{} is incomplete: it has no {missing:?}",
            root.display()
        ));
    }
    Ok(files)
}
