use std::path::{Path, PathBuf};

// The completeness rule, shared with the crate's tests.
#[path = "src/chrome_setup/extension_files.rs"]
mod extension_files;
use extension_files::extension_files;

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
