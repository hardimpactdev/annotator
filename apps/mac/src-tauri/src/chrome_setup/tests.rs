use super::{extension_id, files, Files, Setup, EXTENSION, EXTENSION_SOURCE};
use crate::testutil::temp_dir;

#[path = "extension_files.rs"]
mod extension_files;
use serde_json::{json, Value};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

/// A synthetic embedded extension.
const BUNDLED: Files = &[
    (
        "manifest.json",
        br#"{"name":"Annotator Chrome Bridge","version":"0.2.0"}"#,
    ),
    ("background.js", b"// 0.2.0\n"),
    ("icons/icon-16.png", &[137, 80, 78, 71]),
    ("icons/icon-128.png", &[137, 80, 78, 71, 0, 1]),
];

/// Every file under `folder` with its bytes, sorted by path.
fn tree(folder: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    files(folder)
        .unwrap()
        .into_iter()
        .map(|rel| {
            let bytes = std::fs::read(folder.join(&rel)).unwrap();
            (rel, bytes)
        })
        .collect()
}

/// The embedded files as a sorted tree.
fn expected(bundled: Files) -> Vec<(PathBuf, Vec<u8>)> {
    let mut out: Vec<_> = bundled
        .iter()
        .map(|(name, body)| (PathBuf::from(name), body.to_vec()))
        .collect();
    out.sort();
    out
}

/// What the extension folder's parent holds besides `extension`.
fn leftovers(setup: &Setup) -> Vec<String> {
    std::fs::read_dir(setup.folder())
        .map(|entries| {
            entries
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|name| name != "extension")
                .collect()
        })
        .unwrap_or_default()
}

/// A temporary home, a synthetic embedded extension and a fake helper binary.
fn fixture(name: &str) -> (Setup, PathBuf) {
    let root = temp_dir(name);
    std::fs::create_dir_all(&root).unwrap();
    let root = std::fs::canonicalize(root).unwrap();
    std::fs::create_dir_all(root.join("Annotator.app/Contents/Resources")).unwrap();
    let helper = root.join("Annotator.app/Contents/Resources/annotator-core");
    std::fs::write(&helper, "binary").unwrap();
    let home = root.join("home");
    std::fs::create_dir_all(&home).unwrap();
    (
        Setup {
            home,
            helper,
            bundled: BUNDLED,
        },
        root,
    )
}

fn read(path: &Path) -> Value {
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn origin(setup: &Setup) -> Value {
    json!([format!(
        "chrome-extension://{}/",
        extension_id(&setup.extension())
    )])
}

#[test]
fn extension_ids_match_chromium_for_a_known_path() {
    // Computed by Chromium's algorithm (the former `computeExtensionIdFromPath`).
    let known = Path::new(
        "/Users/test/Library/Application Support/com.nckrtl.annotator/chrome-bridge/extension",
    );
    assert_eq!(extension_id(known), "lbhplkaeoeipncdppddllemhfhhejjol");
    // A real folder uses its real path, like Chrome does.
    let (_, root) = fixture("chrome-id");
    let real = root.join("real");
    std::fs::create_dir_all(&real).unwrap();
    let linked = root.join("linked");
    std::os::unix::fs::symlink(&real, &linked).unwrap();
    assert_eq!(extension_id(&linked), extension_id(&real));
    assert!(extension_id(&linked)
        .bytes()
        .all(|b| (b'a'..=b'p').contains(&b)));
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn launch_never_creates_a_setup() {
    let (setup, root) = fixture("chrome-unasked");
    assert_eq!(setup.refresh(), Ok(false));
    assert!(!setup.manifest().exists());
    assert!(!setup.folder().exists());
    let status = setup.status();
    assert_eq!(
        (
            status["installed"].clone(),
            status["available"].clone(),
            status["current"].clone()
        ),
        (json!(false), json!(true), json!(false))
    );
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn setup_writes_a_locked_manifest_and_copies_the_extension() {
    let (setup, root) = fixture("chrome-install");
    setup.install().unwrap();
    let manifest = read(&setup.manifest());
    assert_eq!(manifest["name"], "com.nckrtl.annotator.chrome");
    assert_eq!(manifest["type"], "stdio");
    assert_eq!(manifest["path"], json!(setup.helper));
    assert_eq!(manifest["allowed_origins"], origin(&setup));
    assert_eq!(
        std::fs::metadata(setup.manifest())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o644
    );
    assert_eq!(tree(&setup.extension()), expected(BUNDLED));
    for rel in files(&setup.extension()).unwrap() {
        let mode = std::fs::metadata(setup.extension().join(rel))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o644);
    }
    assert_eq!(
        std::fs::metadata(setup.extension().join("icons"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o755
    );
    let status = setup.status();
    assert_eq!(
        (status["installed"].clone(), status["current"].clone()),
        (json!(true), json!(true))
    );
    assert_eq!(
        status["extensionId"],
        json!(extension_id(&setup.extension()))
    );
    assert_eq!(
        setup.refresh(),
        Ok(false),
        "an up-to-date setup is left alone"
    );
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn launch_moves_a_node_setup_to_this_helper_with_the_same_extension_id() {
    let (setup, root) = fixture("chrome-upgrade");
    // The former shell launcher layout, with a 0.1.0 extension in the same folder.
    let folder = setup.folder();
    std::fs::create_dir_all(folder.join("bin")).unwrap();
    std::fs::create_dir_all(folder.join("companion")).unwrap();
    std::fs::create_dir_all(setup.extension()).unwrap();
    let launcher = folder.join("bin/annotator-chrome-host");
    std::fs::write(&launcher, "#!/bin/sh\nexec node host.mjs \"$@\"\n").unwrap();
    std::fs::write(folder.join("companion/host.mjs"), "// node").unwrap();
    std::fs::write(
        setup.extension().join("manifest.json"),
        r#"{"version":"0.1.0"}"#,
    )
    .unwrap();
    std::fs::write(setup.extension().join("stale.js"), "old").unwrap();
    let old_id = extension_id(&setup.extension());
    let old_manifest = json!({"name": "com.nckrtl.annotator.chrome", "description": "Annotator Chrome Surface Companion",
        "path": launcher, "type": "stdio", "allowed_origins": [format!("chrome-extension://{old_id}/")]});
    std::fs::create_dir_all(setup.manifest().parent().unwrap()).unwrap();
    std::fs::write(
        setup.manifest(),
        serde_json::to_vec_pretty(&old_manifest).unwrap(),
    )
    .unwrap();
    assert_eq!(setup.status()["current"], false);

    assert_eq!(setup.refresh(), Ok(true));
    let manifest = read(&setup.manifest());
    assert_eq!(manifest["path"], json!(setup.helper));
    assert_eq!(
        manifest["allowed_origins"],
        json!([format!("chrome-extension://{old_id}/")])
    );
    assert_eq!(
        extension_id(&setup.extension()),
        old_id,
        "the folder and its ID stay"
    );
    assert_eq!(
        read(&setup.extension().join("manifest.json"))["version"],
        "0.2.0"
    );
    assert!(!setup.extension().join("stale.js").exists());
    assert!(!folder.join("bin").exists() && !folder.join("companion").exists());
    assert_eq!(setup.status()["current"], true);
    assert_eq!(setup.refresh(), Ok(false));

    // A moved app rewrites the path again.
    let moved = root.join("Moved.app/annotator-core");
    std::fs::create_dir_all(moved.parent().unwrap()).unwrap();
    std::fs::write(&moved, "binary").unwrap();
    let moved_setup = Setup {
        home: setup.home.clone(),
        helper: moved.clone(),
        bundled: setup.bundled,
    };
    assert_eq!(moved_setup.refresh(), Ok(true));
    assert_eq!(read(&setup.manifest())["path"], json!(moved));
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn an_altered_folder_is_out_of_date_and_gets_replaced() {
    let (setup, root) = fixture("chrome-altered");
    setup.install().unwrap();
    let id = extension_id(&setup.extension());
    let extension = setup.extension();
    let alterations: [(&str, &dyn Fn()); 4] = [
        ("a changed icon", &|| {
            std::fs::write(extension.join("icons/icon-16.png"), [0]).unwrap()
        }),
        ("an extra file", &|| {
            std::fs::write(extension.join("icons/extra.png"), [0]).unwrap()
        }),
        ("a missing file", &|| {
            std::fs::remove_file(extension.join("background.js")).unwrap()
        }),
        ("a symlink", &|| {
            std::fs::remove_file(extension.join("background.js")).unwrap();
            std::os::unix::fs::symlink(
                extension.join("manifest.json"),
                extension.join("background.js"),
            )
            .unwrap();
        }),
    ];
    for (what, alter) in alterations {
        alter();
        assert_eq!(setup.status()["current"], false, "{what}");
        assert_eq!(setup.refresh(), Ok(true), "{what}");
        assert_eq!(tree(&extension), expected(BUNDLED), "{what}");
        assert_eq!(extension_id(&extension), id, "{what}: the ID stays");
        assert_eq!(setup.status()["current"], true, "{what}");
        assert!(
            leftovers(&setup).is_empty(),
            "{what}: {:?}",
            leftovers(&setup)
        );
    }
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn a_failed_write_leaves_no_partial_folder() {
    // `a` is a file, so `a/b` cannot be written.
    const BROKEN: Files = &[("manifest.json", b"{}"), ("a", b"1"), ("a/b", b"2")];

    // A first setup fails without a folder or a manifest.
    let (mut setup, root) = fixture("chrome-write-fails");
    setup.bundled = BROKEN;
    let error = setup.install().unwrap_err();
    assert!(error.starts_with("Could not update"), "{error}");
    assert!(!setup.extension().exists());
    assert!(!setup.manifest().exists());
    assert!(leftovers(&setup).is_empty(), "{:?}", leftovers(&setup));

    // A failed update keeps the old folder whole, with its ID.
    setup.bundled = BUNDLED;
    setup.install().unwrap();
    let id = extension_id(&setup.extension());
    setup.bundled = BROKEN;
    let error = setup.refresh().unwrap_err();
    assert!(error.starts_with("Could not update"), "{error}");
    assert_eq!(tree(&setup.extension()), expected(BUNDLED));
    assert_eq!(extension_id(&setup.extension()), id);
    assert!(leftovers(&setup).is_empty(), "{:?}", leftovers(&setup));
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn a_build_without_the_extension_cannot_set_up() {
    let (mut setup, root) = fixture("chrome-unavailable");
    setup.bundled = &[];
    assert_eq!(
        setup.install(),
        Err("This build of Annotator has no Chrome extension.".into())
    );
    assert_eq!(setup.status()["available"], false);
    assert!(!setup.manifest().exists());
    assert!(!setup.folder().exists());

    // An existing setup stays as it is.
    setup.bundled = BUNDLED;
    setup.install().unwrap();
    setup.bundled = &[];
    assert_eq!(setup.refresh(), Ok(false));
    assert_eq!(tree(&setup.extension()), expected(BUNDLED));
    assert_eq!(setup.status()["current"], false);
    let _ = std::fs::remove_dir_all(root);
}

/// The real embedded files match `apps/chrome/dist/extension` byte for byte, icons too,
/// and a setup writes exactly them.
#[test]
fn an_extension_with_a_missing_asset_is_incomplete() {
    let root = temp_dir("chrome-incomplete");
    let folder = root.join("extension");
    std::fs::create_dir_all(folder.join("icons")).unwrap();
    for name in extension_files::EXTENSION_FILES {
        std::fs::write(folder.join(name), name).unwrap();
    }
    std::fs::write(folder.join("icons/extra.png"), [1]).unwrap();
    let all = extension_files::extension_files(&folder).unwrap();
    assert_eq!(all.len(), 10, "extra files are embedded too: {all:?}");

    // The builder writes the manifest before the popup assets.
    std::fs::remove_file(folder.join("popup.css")).unwrap();
    let error = extension_files::extension_files(&folder).unwrap_err();
    assert!(
        error.contains("is incomplete") && error.contains("popup.css"),
        "{error}"
    );
    std::fs::write(folder.join("popup.css"), "").unwrap();

    std::fs::remove_file(folder.join("background.js")).unwrap();
    std::os::unix::fs::symlink(folder.join("popup.js"), folder.join("background.js")).unwrap();
    assert!(
        extension_files::extension_files(&folder).is_err(),
        "a symlink"
    );
    assert!(extension_files::extension_files(&root.join("missing")).is_err());
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn the_embedded_extension_matches_the_built_folder() {
    let source = Path::new(EXTENSION_SOURCE);
    if EXTENSION.is_empty() {
        #[cfg(not(debug_assertions))]
        panic!("only a debug build may omit the extension");
        // The same rule as `build.rs`: an incomplete folder embeds nothing.
        assert!(
            extension_files::extension_files(source).is_err(),
            "{} is complete, but the build embedded nothing",
            source.display()
        );
        return;
    }
    assert_eq!(expected(EXTENSION), tree(source));
    for icon in [16, 32, 48, 128] {
        let name = format!("icons/icon-{icon}.png");
        assert!(EXTENSION.iter().any(|(n, _)| *n == name), "{name}");
    }
    let (mut setup, root) = fixture("chrome-embedded");
    setup.bundled = EXTENSION;
    setup.install().unwrap();
    assert_eq!(tree(&setup.extension()), tree(source));
    assert_eq!(setup.status()["current"], true);
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn removal_deletes_only_annotators_files() {
    let (setup, root) = fixture("chrome-remove");
    setup.install().unwrap();
    let hosts = setup.manifest().parent().unwrap().to_owned();
    std::fs::write(hosts.join("com.example.other.json"), "{}").unwrap();
    let profile = setup
        .home
        .join("Library/Application Support/Google/Chrome/Default");
    std::fs::create_dir_all(&profile).unwrap();
    std::fs::write(profile.join("Preferences"), "{}").unwrap();

    let surfaces = crate::surfaces::directory(&setup.home);
    std::fs::create_dir_all(&surfaces).unwrap();
    let write = |pid: u32, file: Value| {
        std::fs::write(surfaces.join(format!("{pid}.json")), file.to_string()).unwrap()
    };
    // What the former Node helper wrote, for `pid`, on port 40000.
    let node_file = |pid: u32| {
        json!({"pid": pid, "surfaces": [], "control": {"sessionId": "s",
            "activateUrl": "http://127.0.0.1:40000/capture/activate",
            "deactivateUrl": "http://127.0.0.1:40000/capture/deactivate",
            "token": "synthetic", "surfaceKind": "browser"}})
    };
    let mut unrelated = std::process::Command::new("/bin/sleep")
        .arg("30")
        .spawn()
        .unwrap();
    let mut other = std::process::Command::new("/bin/sleep")
        .arg("30")
        .spawn()
        .unwrap();
    let mut exited = std::process::Command::new("/usr/bin/true").spawn().unwrap();
    exited.wait().unwrap();

    // Another live app publishes an idle browser control under the shared contract. Even the
    // Node helper's exact shape does not make it Chrome's: its process is not a browser.
    write(unrelated.id(), node_file(unrelated.id()));
    write(
        other.id(),
        json!({"pid": other.id(), "surfaces": [], "control": {"sessionId": "x",
        "activateUrl": "http://127.0.0.1:41000/panel/activate", "deactivateUrl": "http://127.0.0.1:41000/panel/deactivate",
        "token": "synthetic", "surfaceKind": "browser"}}),
    );
    assert_eq!(
        setup.status()["connected"],
        false,
        "another app's control is no Chrome connection"
    );

    // A running helper marks its file. The live test process stands in for Chrome.
    let live = std::process::id();
    let mut marked = node_file(live);
    marked["control"]["owner"] = json!("com.nckrtl.annotator.chrome");
    write(live, marked);
    assert_eq!(setup.status()["connected"], true);
    // A Node helper's file left by a Chrome that has exited.
    write(exited.id(), node_file(exited.id()));
    write(
        22222,
        json!({"pid": 22222, "surfaces": [{"id": "electron-panel-1"}]}),
    );
    // Chrome-like surface ids alone are not ownership.
    write(
        33333,
        json!({"pid": 33333, "surfaces": [{"id": "chrome-win-1-tab-1"}],
        "control": {"surfaceKind": "browser", "activateUrl": "http://127.0.0.1:1/capture/activate"}}),
    );
    std::fs::write(
        surfaces.join("notes.json"),
        json!({"surfaces": []}).to_string(),
    )
    .unwrap();
    // A marked file whose name does not match its PID.
    let mut misnamed = node_file(44444);
    misnamed["control"]["owner"] = json!("com.nckrtl.annotator.chrome");
    write(55555, misnamed);

    assert_eq!(setup.remove(), Ok(2));
    assert!(!surfaces.join(format!("{live}.json")).exists());
    assert!(!surfaces.join(format!("{}.json", exited.id())).exists());
    assert!(!setup.manifest().exists());
    assert!(!setup.folder().exists());
    assert!(hosts.join("com.example.other.json").exists());
    assert!(profile.join("Preferences").exists());
    let kept = [
        format!("{}.json", unrelated.id()),
        format!("{}.json", other.id()),
        "22222.json".into(),
        "33333.json".into(),
        "notes.json".into(),
        "55555.json".into(),
    ];
    for kept in kept {
        assert!(surfaces.join(&kept).exists(), "{kept}");
    }
    let status = setup.status();
    assert_eq!(
        (status["installed"].clone(), status["connected"].clone()),
        (json!(false), json!(false))
    );
    assert_eq!(setup.remove(), Ok(0), "removing twice is fine");
    let _ = unrelated.kill();
    let _ = other.kill();
    let _ = unrelated.wait();
    let _ = other.wait();
    let _ = std::fs::remove_dir_all(root);
}
