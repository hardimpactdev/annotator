use super::{extension_id, Setup};
use crate::testutil::temp_dir;
use serde_json::{json, Value};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

/// A temporary home, a fake bundled extension and a fake helper binary.
fn fixture(name: &str) -> (Setup, PathBuf) {
    let root = temp_dir(name);
    std::fs::create_dir_all(&root).unwrap();
    let root = std::fs::canonicalize(root).unwrap();
    let bundled = root.join("Annotator.app/Contents/Resources/chrome-extension");
    std::fs::create_dir_all(bundled.join("icons")).unwrap();
    std::fs::write(
        bundled.join("manifest.json"),
        r#"{"name":"Annotator Chrome Bridge","version":"0.2.0"}"#,
    )
    .unwrap();
    std::fs::write(bundled.join("background.js"), "// 0.2.0\n").unwrap();
    std::fs::write(bundled.join("icons/icon-16.png"), [137, 80, 78, 71]).unwrap();
    let helper = root.join("Annotator.app/Contents/Resources/annotator-core");
    std::fs::write(&helper, "binary").unwrap();
    let home = root.join("home");
    std::fs::create_dir_all(&home).unwrap();
    (
        Setup {
            home,
            helper,
            bundled,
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
    let (setup, root) = fixture("chrome-id");
    let linked = root.join("linked");
    std::os::unix::fs::symlink(&setup.bundled, &linked).unwrap();
    assert_eq!(extension_id(&linked), extension_id(&setup.bundled));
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
    assert_eq!(
        std::fs::read(setup.extension().join("icons/icon-16.png")).unwrap(),
        [137, 80, 78, 71]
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
        bundled: setup.bundled.clone(),
    };
    assert_eq!(moved_setup.refresh(), Ok(true));
    assert_eq!(read(&setup.manifest())["path"], json!(moved));
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn a_build_without_the_extension_cannot_set_up() {
    let (mut setup, root) = fixture("chrome-unavailable");
    setup.bundled = root.join("missing");
    assert!(setup.install().is_err());
    assert_eq!(setup.status()["available"], false);
    assert!(!setup.manifest().exists());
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
