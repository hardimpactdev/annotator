use std::path::{Path, PathBuf};

/// Files a built Chrome extension must have. `apps/chrome/scripts/build.mjs` writes them.
const EXTENSION_FILES: [&str; 9] = [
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

fn main() {
    println!("cargo:rerun-if-changed=src/listener.c");
    cc::Build::new().file("src/listener.c").compile("listener");
    embed_chrome_extension();
}

/// Writes `$OUT_DIR/chrome_extension.rs`, which embeds every file of the built extension
/// with `include_bytes!`. A release build fails without a complete extension. A debug
/// build then embeds no files, and Settings says this build has no Chrome extension.
fn embed_chrome_extension() {
    println!("cargo:rerun-if-env-changed=ANNOTATOR_CHROME_EXTENSION_DIR");
    let source = std::env::var_os("ANNOTATOR_CHROME_EXTENSION_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(&std::env::var_os("CARGO_MANIFEST_DIR").unwrap())
                .join("../../chrome/dist/extension")
        });
    // Cargo scans a watched folder for changes to any file in it.
    println!("cargo:rerun-if-changed={}", source.display());
    let release = std::env::var("PROFILE").as_deref() == Ok("release");
    let files = match extension_files(&source) {
        Ok(files) => files,
        Err(problem) if release => panic!(
            "\n\nThe release build embeds the Chrome extension, but {problem}.\n\
             Build it first, from the repository root:\n\
             bun run --cwd packages/annotator build && bun run --cwd apps/chrome build\n\n"
        ),
        Err(problem) => {
            println!(
                "cargo:warning=This debug build has no Chrome extension: {problem}. \
                 Build apps/chrome to embed it."
            );
            Vec::new()
        }
    };
    let source = std::fs::canonicalize(&source).unwrap_or(source);
    let mut code = format!(
        "/// The folder this build read.\npub const SOURCE: &str = {:?};\n",
        source.to_str().expect("extension paths are UTF-8")
    );
    code += "pub static FILES: &[(&str, &[u8])] = &[\n";
    for name in &files {
        let path = source.join(name);
        println!("cargo:rerun-if-changed={}", path.display());
        let path = path.to_str().expect("extension paths are UTF-8");
        code += &format!("    ({name:?}, include_bytes!({path:?})),\n");
    }
    code += "];\n";
    let out = Path::new(&std::env::var_os("OUT_DIR").unwrap()).join("chrome_extension.rs");
    std::fs::write(out, code).expect("write chrome_extension.rs");
}

/// Relative paths of every regular file under `root`, sorted, with `/` separators. Fails
/// when the folder is missing, a required file is missing, or an entry is a symlink or
/// another special file.
fn extension_files(root: &Path) -> Result<Vec<String>, String> {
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
