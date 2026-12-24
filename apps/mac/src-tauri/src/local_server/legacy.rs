//! Identify the detached server from older Mac builds. Fail closed on inspection errors.
use super::{api, LocalServer};
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

unsafe extern "C" {
    fn owns_listener(pid: i32, port: u16) -> bool;
}

fn start_time(pid: i32) -> Option<SystemTime> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let size = std::mem::size_of_val(&info) as i32;
    // Only read a complete proc_bsdinfo returned by the kernel.
    let info = unsafe {
        if libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        ) != size
        {
            return None;
        }
        info.assume_init()
    };
    Some(
        UNIX_EPOCH
            + Duration::from_secs(info.pbi_start_tvsec)
            + Duration::from_micros(info.pbi_start_tvusec),
    )
}

fn command(pid: i32) -> Option<(String, String)> {
    // KERN_PROCARGS2 gives argc, executable path, padding and nul-separated argv.
    // Read only the executable and the script, never print the command line.
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut bytes = vec![0u8; 1024 * 1024];
    let mut size = bytes.len();
    let result = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            3,
            bytes.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if result != 0 || size < 5 {
        return None;
    }
    let argc = i32::from_ne_bytes(bytes[..4].try_into().ok()?);
    let data = &bytes[4..size];
    let end = data.iter().position(|b| *b == 0)?;
    let basename = |s: &[u8]| {
        Path::new(std::str::from_utf8(s).ok()?)
            .file_name()?
            .to_str()
            .map(str::to_owned)
    };
    let program = basename(&data[..end])?;
    let script = if argc >= 2 {
        let start = end + data[end..].iter().position(|b| *b != 0)?;
        basename(data[start..].split(|b| *b == 0).nth(1)?).unwrap_or_default()
    } else {
        String::new()
    };
    Some((program, script))
}

pub(crate) fn may_own_store(pid: i32, written: SystemTime) -> bool {
    if pid == 1 {
        return false;
    }
    if unsafe { libc::kill(pid, 0) } != 0 {
        return std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH);
    }
    if start_time(pid).is_some_and(|start| start > written) {
        return false;
    }
    if pid == std::process::id() as i32 {
        return true;
    }
    command(pid).is_none_or(|(program, script)| {
        let name = program.to_ascii_lowercase();
        script == "serve.mjs"
            || ["node", "bun", "deno", "annotator"]
                .iter()
                .any(|token| name.contains(token))
    })
}

fn candidate(local: &LocalServer) -> Option<(i32, SystemTime)> {
    let file = local.state();
    let state: Value = serde_json::from_slice(&fs::read(&file).ok()?).ok()?;
    let pid = i32::try_from(state["pid"].as_i64()?).ok()?;
    if pid <= 1 || pid == std::process::id() as i32 {
        return None;
    }
    let url = url::Url::parse(state["url"].as_str()?).ok()?;
    if LocalServer::new(&url, &local.home)?.port != local.port {
        return None;
    }
    let written = fs::metadata(&file).ok()?.modified().ok()?;
    let start = start_time(pid)?;
    if start > written {
        return None;
    }
    let (program, script) = command(pid)?;
    let program = program.to_ascii_lowercase();
    let runtime = matches!(
        program.as_str(),
        "node" | "nodejs" | "bun" | "deno" | "python" | "python3"
    ) || program
        .strip_prefix("python3.")
        .is_some_and(|v| v.parse::<u16>().is_ok());
    if !runtime || script != "serve.mjs" || !unsafe { owns_listener(pid, local.port) } {
        return None;
    }
    Some((pid, start))
}

pub async fn takeover(local: &LocalServer) -> bool {
    let check = || {
        let local = local.clone();
        tokio::task::spawn_blocking(move || candidate(&local))
    };
    let Ok(Some(identity)) = check().await else {
        return false;
    };
    let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(2))
        .build()
    else {
        return false;
    };
    let Ok(reply) = client
        .get(format!("http://127.0.0.1:{}/health", local.port))
        .send()
        .await
    else {
        return false;
    };
    if !reply.status().is_success()
        || !reply
            .json::<Value>()
            .await
            .is_ok_and(|v| v["service"] == api::SERVICE)
    {
        return false;
    }
    // Recheck identity after network I/O. Only signal the verified listener.
    let local = local.clone();
    tokio::task::spawn_blocking(move || {
        candidate(&local) == Some(identity)
            && start_time(identity.0) == Some(identity.1)
            && unsafe { libc::kill(identity.0, libc::SIGTERM) == 0 }
    })
    .await
    .unwrap_or(false)
}
