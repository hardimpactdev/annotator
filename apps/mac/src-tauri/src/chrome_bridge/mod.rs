//! Helper mode: `annotator-core` as the native messaging host of Annotator's Chrome extension.
//!
//! Chrome starts the binary with the extension origin as the first argument. The helper
//! then talks native messages on stdin and stdout, publishes a surface file for the Swift
//! capture helper and serves an authenticated loopback API. It starts nothing else.
//! The message contract is `apps/chrome/src/shared/protocol.ts`.
pub mod framing;
pub mod host;
pub mod sanitize;
pub mod server;
pub mod surface;
#[cfg(test)]
mod tests;

use futures_util::future::BoxFuture;
use sanitize::Rect;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

/// Also the native messaging manifest's file name.
pub const NATIVE_HOST_NAME: &str = "com.nckrtl.annotator.chrome";
pub const PROTOCOL_VERSION: u32 = 1;
pub const SURFACE_ID_PREFIX: &str = "chrome-";

/// Chrome passes the calling extension's origin first.
pub fn is_helper_launch(first: Option<&str>) -> bool {
    first.is_some_and(|arg| arg.starts_with("chrome-extension://"))
}

pub type WindowIds = Arc<dyn Fn(u32, Rect) -> BoxFuture<'static, Option<u64>> + Send + Sync>;

pub struct Config {
    pub surfaces_dir: PathBuf,
    pub chrome_pid: u32,
    pub hit_timeout: Duration,
    pub activate_timeout: Duration,
    /// An active capture ends after this long without a hit test.
    pub lease: Duration,
    pub caller_poll: Duration,
    pub window_ids: WindowIds,
}

impl Config {
    pub fn new(surfaces_dir: PathBuf, chrome_pid: u32) -> Self {
        Self {
            surfaces_dir,
            chrome_pid,
            hit_timeout: Duration::from_millis(120),
            activate_timeout: Duration::from_millis(350),
            lease: Duration::from_secs(30),
            caller_poll: Duration::from_secs(5),
            window_ids: Arc::new(|pid, bounds| Box::pin(window_id(pid, bounds))),
        }
    }

    /// Debug builds only. The end-to-end test sets longer deadlines, because a shared CI
    /// machine can freeze for longer than the real ones. Release builds always keep those.
    #[cfg(debug_assertions)]
    fn use_test_deadline(&mut self, milliseconds: Option<&str>) {
        let deadline = milliseconds
            .and_then(|ms| ms.parse().ok())
            .filter(|ms| *ms > 0);
        if let Some(deadline) = deadline.map(Duration::from_millis) {
            self.hit_timeout = deadline;
            self.activate_timeout = deadline;
        }
    }
}

/// Runs helper mode until Chrome closes stdin or a signal arrives. Logs go to stderr only;
/// stdout carries only native messages.
pub fn main() -> ! {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("start the Chrome helper runtime");
    let code = runtime.block_on(async {
        #[cfg_attr(not(debug_assertions), allow(unused_mut))]
        let mut config = Config::new(surface::directory(), chrome_pid());
        #[cfg(debug_assertions)]
        config.use_test_deadline(std::env::var("ANNOTATOR_TEST_DEADLINE_MS").ok().as_deref());
        let host = match host::Host::start(config, tokio::io::stdout()).await {
            Ok(host) => host,
            Err(error) => {
                eprintln!("annotator-core: could not start the Chrome helper: {error}");
                return 1;
            }
        };
        use tokio::signal::unix::{signal, SignalKind};
        let mut signals = [
            SignalKind::interrupt(),
            SignalKind::terminate(),
            SignalKind::hangup(),
        ]
        .map(|kind| signal(kind).expect("install signal handler"));
        let [int, term, hup] = &mut signals;
        tokio::select! {
            _ = host.read(tokio::io::stdin()) => {},
            _ = int.recv() => {},
            _ = term.recv() => {},
            _ = hup.recv() => {},
        }
        host.stop();
        0
    });
    // The stdin reader blocks a thread until Chrome closes the pipe. Do not wait for it.
    std::process::exit(code);
}

/// A new random 256-bit token, base64url without padding.
pub fn random_token() -> std::io::Result<String> {
    use base64::Engine;
    use ring::rand::SecureRandom;
    let mut bytes = [0u8; 32];
    ring::rand::SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| std::io::Error::other("no system randomness"))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

/// Whether an executable path names a browser's main process.
pub fn is_browser(path: &str) -> bool {
    const NAMES: [&str; 10] = [
        "Google Chrome",
        "Google Chrome for Testing",
        "Google Chrome Canary",
        "Google Chrome Beta",
        "Google Chrome Dev",
        "Chromium",
        "Brave Browser",
        "Arc",
        "Vivaldi",
        "Microsoft Edge",
    ];
    NAMES.iter().any(|name| path.ends_with(name)) && !path.contains("Helper")
}

/// Chrome's browser PID: `ANNOTATOR_CHROME_PID`, or the first browser process above this one.
fn chrome_pid() -> u32 {
    if let Some(pid) = std::env::var("ANNOTATOR_CHROME_PID")
        .ok()
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|p| *p > 0)
    {
        return pid;
    }
    let start = std::os::unix::process::parent_id();
    browser_ancestor(start, process_info)
}

/// Walks up at most six processes from `start`. Falls back to the nearest Chrome-named
/// process, then to `start`.
pub fn browser_ancestor(start: u32, info: impl Fn(u32) -> Option<(u32, String)>) -> u32 {
    let (mut current, mut candidate) = (start, start);
    for _ in 0..6 {
        if current <= 1 {
            break;
        }
        let Some((parent, path)) = info(current) else {
            break;
        };
        if is_browser(&path) {
            return current;
        }
        if path.contains("Chrome") || path.contains("Chromium") {
            candidate = current;
        }
        if parent <= 1 || parent == current {
            break;
        }
        current = parent;
    }
    candidate
}

/// The executable path of `pid`.
pub fn process_path(pid: u32) -> Option<String> {
    process_info(pid).map(|(_, path)| path)
}

/// The parent PID and executable path of `pid`.
fn process_info(pid: u32) -> Option<(u32, String)> {
    // SAFETY: both calls write at most the given buffer size into owned buffers.
    unsafe {
        let mut info: libc::proc_bsdinfo = std::mem::zeroed();
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
        let read = libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast(),
            size,
        );
        if read != size {
            return None;
        }
        let mut path = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        let length = libc::proc_pidpath(pid as i32, path.as_mut_ptr().cast(), path.len() as u32);
        if length <= 0 {
            return None;
        }
        path.truncate(length as usize);
        Some((info.pbi_ppid, String::from_utf8_lossy(&path).into_owned()))
    }
}

/// Finds the topmost on-screen CoreGraphics window of `pid` within 6 pt of `bounds`.
/// Reads only owner, layer, alpha, bounds and number, never titles.
/// `ANNOTATOR_DISABLE_CGWINDOW_LOOKUP=1` turns it off.
const WINDOW_LOOKUP: &str = r#"
function run(argv) {
  ObjC.import("CoreGraphics");
  var pid = Number(argv[0]);
  var tx = Number(argv[1]), ty = Number(argv[2]), tw = Number(argv[3]), th = Number(argv[4]);
  if (!pid || !isFinite(tx) || !isFinite(ty) || !isFinite(tw) || !isFinite(th)) return "";
  var ref = $.CGWindowListCopyWindowInfo(1 | 16, 0);
  if (!ref) return "";
  var list = ObjC.deepUnwrap(ObjC.castRefToObject(ref)) || [];
  var best = null;
  var bestScore = Infinity;
  for (var i = 0; i < list.length; i++) {
    var w = list[i];
    if (!w || w.kCGWindowOwnerPID !== pid) continue;
    var layer = w.kCGWindowLayer;
    if (typeof layer !== "number" || layer < 0 || layer >= 20) continue;
    if (typeof w.kCGWindowAlpha === "number" && w.kCGWindowAlpha <= 0) continue;
    var b = w.kCGWindowBounds;
    if (!b) continue;
    var dx = Math.abs((b.X || 0) - tx);
    var dy = Math.abs((b.Y || 0) - ty);
    var dw = Math.abs((b.Width || 0) - tw);
    var dh = Math.abs((b.Height || 0) - th);
    if (dx <= 6 && dy <= 6 && dw <= 6 && dh <= 6) {
      var score = dx + dy + dw + dh;
      if (score < bestScore) {
        bestScore = score;
        best = w.kCGWindowNumber;
        if (score === 0) break;
      }
    }
  }
  return best ? String(best) : "";
}
"#;

async fn window_id(pid: u32, bounds: Rect) -> Option<u64> {
    if std::env::var("ANNOTATOR_DISABLE_CGWINDOW_LOOKUP").as_deref() == Ok("1") || pid == 0 {
        return None;
    }
    let mut command = tokio::process::Command::new("/usr/bin/osascript");
    command
        .args(["-l", "JavaScript", "-e", WINDOW_LOOKUP, "--"])
        .args([pid as f64, bounds.x, bounds.y, bounds.width, bounds.height].map(|n| n.to_string()))
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_millis(500), command.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<u64>()
        .ok()
        .filter(|n| *n > 0)
}
