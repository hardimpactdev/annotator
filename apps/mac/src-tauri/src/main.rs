#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod annotation_store;
mod annotations;
mod app;
mod chrome_bridge;
mod chrome_setup;
mod commands;
mod geometry;
mod helper;
mod hotkey;
mod http;
mod local_server;
mod operator;
mod orbit;
mod panels;
mod pending;
pub mod processor;
mod outbox;
mod projects;
mod queue;
mod retention;
mod service_url;
mod settings;
mod surfaces;
#[cfg(test)]
mod testutil;
mod windows;
mod runtime;

use std::io::Write;
use std::path::Path;

/// The size at which `annotator.log` moves to `annotator.previous.log`.
const LOG_LIMIT: u64 = 1_000_000;

/// Appends a line to ~/Library/Logs/Annotator/annotator.log and stderr. The log keeps at most
/// about two files of `LOG_LIMIT` bytes.
pub fn log(message: &str) {
    eprintln!("{message}");
    let dir = settings::home().join("Library/Logs/Annotator");
    let time = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    append_bounded(&dir, "annotator", &format!("{time} {message}"), LOG_LIMIT);
}

fn append_bounded(dir: &Path, name: &str, line: &str, limit: u64) {
    let _ = std::fs::create_dir_all(dir);
    let file = dir.join(format!("{name}.log"));
    if std::fs::metadata(&file).is_ok_and(|meta| meta.len() > limit) {
        let _ = std::fs::rename(&file, dir.join(format!("{name}.previous.log")));
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(file) {
        let _ = writeln!(file, "{line}");
    }
}

fn main() {
    // Chrome starts this binary as the extension's native helper. Decide before any app setup:
    // helper mode starts no annotation server, hotkey, capture helper or command loop.
    if chrome_bridge::is_helper_launch(std::env::args_os().nth(1).as_deref().and_then(|a| a.to_str())) {
        chrome_bridge::main();
    }
    app_main();
}

#[tokio::main]
async fn app_main() {
    use std::io::BufRead;
    crate::runtime::initialize();
    let app = crate::runtime::AppHandle::default();
    app.manage(helper::Helper::default());
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .expect("install SIGTERM handler");
    let server = app::setup(&app);
    let reader = app.clone();
    let pipe = tokio::task::spawn_blocking(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let request: serde_json::Value = match serde_json::from_str(&line) { Ok(v) => v, Err(e) => { log(&format!("Bad request: {e}")); continue; } };
            let app = reader.clone();
            // Preserve editor order without blocking the pipe on network requests.
            let ordered = matches!(
                request["command"].as_str(),
                Some("update_comment" | "submit_comment" | "start_dictation" | "stop_dictation"
                    | "cancel_comment" | "stop_annotating" | "hotkey_pressed" | "toggle_annotating")
            );
            let dispatch = async move {
                let result = commands::dispatch(app.clone(), request["command"].as_str().unwrap_or(""), request["args"].clone()).await;
                if request.get("id").is_none() { return; }
                let reply = match result {
                    Ok(value) => serde_json::json!({"id": request["id"], "result": value}),
                    Err(error) => serde_json::json!({"id": request["id"], "error": error}),
                };
                crate::runtime::write(&reply);
            };
            if ordered {
                tokio::runtime::Handle::current().block_on(dispatch);
            } else {
                crate::runtime::spawn(dispatch);
            }
        }
    });
    tokio::select! {
        _ = pipe => {},
        _ = term.recv() => {},
    }
    app.state::<local_server::Control>().send_replace(local_server::Target::Quit);
    helper::stop(&app);
    let _ = tokio::time::timeout(std::time::Duration::from_secs(4), server).await;
    // process::exit skips destructors. Remove owned server files here.
    local_server::abandon();
    // SIGTERM can arrive with stdin still open. Do not join the blocking pipe reader.
    std::process::exit(0);
}

#[cfg(test)]
mod tests {
    #[test]
    fn log_moves_a_full_file_aside() {
        let dir = crate::testutil::temp_dir("annotator-log");
        for index in 0..30 {
            super::append_bounded(&dir, "test", &format!("line {index:02}"), 40);
        }
        let current = std::fs::read_to_string(dir.join("test.log")).unwrap();
        let previous = std::fs::read_to_string(dir.join("test.previous.log")).unwrap();
        assert!(current.len() <= 48 && previous.len() <= 48, "{current:?} {previous:?}");
        assert!(current.ends_with("line 29\n"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
