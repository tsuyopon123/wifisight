mod history;

use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::UpdaterExt;
use wifi_core::{OuiDb, Snapshot};
use wifi_scan::{net::CheckResult, Interface, LinkInfo, ScanOptions};

const OUI_URL: &str = "https://standards-oui.ieee.org/oui/oui.csv";
/// Published releases, newest first, pre-releases included (drafts are hidden without auth).
const RELEASES_API: &str =
    "https://api.github.com/repos/tsuyopon123/wifisight/releases?per_page=20";

struct AppState {
    oui: Arc<Mutex<Option<OuiDb>>>,
    data_dir: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PlatformInfo {
    os: &'static str,
    arch: &'static str,
    version: String,
    location_status: Option<String>,
    oui_entries: usize,
    /// false for the Windows portable exe: the updater would run the NSIS installer instead.
    installable: bool,
}

/// Run blocking work (scans, HTTP) off the async runtime.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// The probe address the UI sent, `None` when blank (= scan locally).
fn probe_addr(probe: Option<String>) -> Option<String> {
    probe.filter(|p| !p.trim().is_empty())
}

#[tauri::command]
fn platform_info(app: tauri::AppHandle, state: State<'_, AppState>) -> PlatformInfo {
    PlatformInfo {
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        // tauri.conf version: CI sets it from the tag (e.g. 0.1.0-beta.3); Cargo stays 0.1.0
        version: app.package_info().version.to_string(),
        location_status: wifi_scan::location_permission_status(),
        oui_entries: state
            .oui
            .lock()
            .unwrap()
            .as_ref()
            .map(|d| d.len())
            .unwrap_or(0),
        installable: !cfg!(windows)
            || std::env::current_exe().is_ok_and(|p| p.with_file_name("uninstall.exe").exists()),
    }
}

/// GET JSON from an external probe (`wifisight-cli serve`). `probe` is "host:port" or a URL.
fn probe_get<'a, T: serde::de::DeserializeOwned>(
    probe: &str,
    path: &str,
    query: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> Result<T, String> {
    let base = probe.trim().trim_end_matches('/');
    let url = if base.contains("://") {
        format!("{base}{path}")
    } else {
        format!("http://{base}{path}")
    };
    // scans (13 s at most) and checks of several pings (13 s) wait for each other, also for those of other clients
    let secs = match path {
        "/check" => 45,
        "/scan" => 25,
        _ => 15,
    };
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(std::time::Duration::from_secs(5)))
        .timeout_global(Some(std::time::Duration::from_secs(secs)))
        .http_status_as_error(false)
        .build()
        .into();
    let mut res = agent
        .get(&url)
        .header("X-WiFiSight", "1") // /check insists on it
        .query_pairs(query)
        .call()
        .map_err(|e| format!("probe {base} unreachable: {e}"))?;
    let status = res.status();
    let body = res
        .body_mut()
        .with_config()
        .limit(64 * 1024 * 1024)
        .read_to_string()
        .map_err(|e| format!("probe {base}: {e}"))?;
    if !status.is_success() {
        return Err(format!("probe {base}: HTTP {}: {body}", status.as_u16()));
    }
    serde_json::from_str(&body).map_err(|e| format!("probe {base}: bad response: {e}"))
}

/// `?iface=`; none = the probe's default interface.
fn iface_query(iface: &Option<String>) -> Option<(&str, &str)> {
    iface.as_deref().map(|i| ("iface", i))
}

/// Probe health check (`GET /`): app name, version, OS.
#[tauri::command]
async fn probe_info(probe: String) -> Result<serde_json::Value, String> {
    blocking(move || probe_get(&probe, "/", [])).await
}

#[tauri::command]
async fn list_interfaces(probe: Option<String>) -> Result<Vec<Interface>, String> {
    blocking(move || match probe_addr(probe) {
        Some(p) => probe_get(&p, "/interfaces", []),
        None => wifi_scan::interfaces().map_err(|e| e.to_string()),
    })
    .await
}

/// Current link of the interface (local or on the probe); polled every second, no scan.
#[tauri::command]
async fn link_info(
    iface: Option<String>,
    probe: Option<String>,
) -> Result<Option<LinkInfo>, String> {
    blocking(move || match probe_addr(probe) {
        Some(p) => probe_get(&p, "/link", iface_query(&iface)),
        None => wifi_scan::link(iface.as_deref()).map_err(|e| e.to_string()),
    })
    .await
}

/// One connectivity check (see `wifi_scan::net::check`), run here or on the probe.
#[tauri::command]
async fn net_check(
    target: String,
    count: u32,
    probe: Option<String>,
) -> Result<CheckResult, String> {
    blocking(move || match probe_addr(probe) {
        Some(p) => probe_get(
            &p,
            "/check",
            [("target", &*target), ("count", &count.to_string())],
        ),
        None => wifi_scan::net::check(&target, count),
    })
    .await
}

#[tauri::command]
async fn scan(
    state: State<'_, AppState>,
    iface: Option<String>,
    probe: Option<String>,
    wait: bool,
) -> Result<Snapshot, String> {
    let oui = state.oui.clone();
    blocking(move || {
        let o = match probe_addr(probe) {
            Some(p) => {
                let o: wifi_scan::ScanOutput = probe_get(&p, "/scan", iface_query(&iface))?;
                wifi_scan::ScanOutput {
                    interface: format!("probe:{}", o.interface),
                    ..o
                }
            }
            None => wifi_scan::scan(&ScanOptions {
                interface: iface,
                trigger: true,
                wait,
            })
            .map_err(|e| e.to_string())?,
        };
        let db = oui.lock().unwrap();
        Ok(Snapshot::new(o.interface, &o.bss, o.warnings, db.as_ref()))
    })
    .await
}

/// Download the IEEE OUI registry into the app data dir and load it.
#[tauri::command]
async fn update_oui_db(state: State<'_, AppState>) -> Result<usize, String> {
    let dir = state.data_dir.clone();
    let oui = state.oui.clone();
    blocking(move || {
        let text = ureq::get(OUI_URL)
            .header("User-Agent", "wifisight")
            .call()
            .map_err(|e| format!("download failed: {e}"))?
            .body_mut()
            .with_config()
            .limit(32 * 1024 * 1024)
            .read_to_string()
            .map_err(|e| format!("download failed: {e}"))?;
        let db = OuiDb::from_ieee_csv(&text);
        if db.is_empty() {
            return Err("downloaded file did not contain OUI entries".into());
        }
        let _ = std::fs::create_dir_all(&dir);
        std::fs::write(dir.join("oui.csv"), &text).map_err(|e| e.to_string())?;
        let n = db.len();
        *oui.lock().unwrap() = Some(db);
        Ok(n)
    })
    .await
}

/// latest.json of the newest published release, betas included. The stable channel instead
/// uses the configured releases/latest endpoint, which skips pre-releases.
fn beta_manifest_url() -> Result<tauri::Url, String> {
    #[derive(serde::Deserialize)]
    struct Asset {
        name: String,
        browser_download_url: String,
    }
    #[derive(serde::Deserialize)]
    struct Release {
        assets: Vec<Asset>,
    }
    // ponytail: env override only exists to point a test build at a local server
    let api = std::env::var("WIFISIGHT_RELEASES_API").unwrap_or_else(|_| RELEASES_API.into());
    let body = ureq::get(&api)
        .header("User-Agent", "wifisight")
        .header("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| format!("release list: {e}"))?
        .body_mut()
        .read_to_string()
        .map_err(|e| format!("release list: {e}"))?;
    let releases: Vec<Release> =
        serde_json::from_str(&body).map_err(|e| format!("release list: {e}"))?;
    let url = releases
        .into_iter()
        .flat_map(|r| r.assets)
        .find(|a| a.name == "latest.json")
        .ok_or("no published release has latest.json")?
        .browser_download_url;
    url.parse().map_err(|e| format!("{url}: {e}"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateMetadata {
    rid: tauri::ResourceId,
    current_version: String,
    version: String,
    date: Option<String>,
    body: Option<String>,
    raw_json: serde_json::Value,
}

/// The updater plugin's `check` with a beta channel added (its JS `check()` can't change the
/// endpoint). Returns what the JS `Update` class takes, so download/install stay the plugin's.
#[tauri::command]
async fn check_update(
    webview: tauri::Webview,
    beta: bool,
) -> Result<Option<UpdateMetadata>, String> {
    let mut builder = webview.updater_builder();
    if beta {
        let url = blocking(beta_manifest_url).await?;
        builder = builder.endpoints(vec![url]).map_err(|e| e.to_string())?;
    }
    let updater = builder.build().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    Ok(Some(UpdateMetadata {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        date: None, // only shown by the plugin's own UI helpers, which we don't use
        body: update.body.clone(),
        raw_json: update.raw_json.clone(),
        rid: webview.resources_table().add(update),
    }))
}

/// Ask where to save with the native dialog, then write there. The webview never names the path,
/// so it can only write where the user picked. `None` = cancelled.
fn save_with_dialog(
    window: &tauri::Window,
    name: &str,
    ext: &str,
    contents: &[u8],
) -> Result<Option<String>, String> {
    let Some(path) = window
        .dialog()
        .file()
        .set_parent(window)
        .set_file_name(name)
        .add_filter(ext.to_uppercase(), &[ext])
        .blocking_save_file()
    // async command: off the main thread, like the plugin's own save
    else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, contents).map_err(|e| e.to_string())?;
    Ok(Some(path.display().to_string()))
}

#[tauri::command]
async fn save_text(
    window: tauri::Window,
    name: String,
    ext: String,
    contents: String,
) -> Result<Option<String>, String> {
    save_with_dialog(&window, &name, &ext, contents.as_bytes())
}

#[tauri::command]
async fn save_bytes(
    window: tauri::Window,
    name: String,
    ext: String,
    contents: Vec<u8>,
) -> Result<Option<String>, String> {
    save_with_dialog(&window, &name, &ext, &contents)
}

/// Survey autosave in the app data dir, so a long walk survives a crash / reload.
#[tauri::command]
fn autosave_write(state: State<'_, AppState>, contents: String) -> Result<(), String> {
    let _ = std::fs::create_dir_all(&state.data_dir);
    let path = state.data_dir.join("survey-autosave.json");
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, contents).map_err(|e| e.to_string())?;
    std::fs::rename(tmp, path).map_err(|e| e.to_string())
}

#[tauri::command]
fn autosave_read(state: State<'_, AppState>) -> Option<String> {
    std::fs::read_to_string(state.data_dir.join("survey-autosave.json")).ok()
}

/// Add lines to the Timeline's recording (see `history`).
#[tauri::command]
async fn history_append(state: State<'_, AppState>, lines: String) -> Result<(), String> {
    let dir = state.data_dir.join("history");
    blocking(move || {
        let now = std::time::UNIX_EPOCH.elapsed().map_err(|e| e.to_string())?;
        history::append(&dir, &lines, now.as_millis() as u64).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
async fn history_read(state: State<'_, AppState>, from: u64, to: u64) -> Result<String, String> {
    let dir = state.data_dir.join("history");
    blocking(move || history::read(&dir, from, to).map_err(|e| e.to_string())).await
}

#[tauri::command]
async fn history_clear(state: State<'_, AppState>) -> Result<(), String> {
    let dir = state.data_dir.join("history");
    blocking(move || history::clear(&dir).map_err(|e| e.to_string())).await
}

#[tauri::command]
fn request_location(app: tauri::AppHandle) -> Result<(), String> {
    app.run_on_main_thread(wifi_scan::request_location_permission)
        .map_err(|e| e.to_string())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("wifisight"));
            let oui = std::fs::read_to_string(data_dir.join("oui.csv"))
                .ok()
                .map(|t| OuiDb::from_ieee_csv(&t));
            app.manage(AppState {
                oui: Arc::new(Mutex::new(oui)),
                data_dir,
            });
            // macOS: SSID/BSSID are redacted without Location Services. setup() runs on the main thread.
            wifi_scan::request_location_permission();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            platform_info,
            list_interfaces,
            probe_info,
            scan,
            link_info,
            net_check,
            update_oui_db,
            save_text,
            autosave_write,
            save_bytes,
            autosave_read,
            history_append,
            history_read,
            history_clear,
            request_location,
            check_update
        ])
        .run(tauri::generate_context!())
        .expect("error while running WiFiSight");
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};

    #[test]
    fn probe_get_encodes_iface() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap().to_string();
        let server = std::thread::spawn(move || {
            let (s, _) = l.accept().unwrap();
            let mut line = String::new();
            BufReader::new(&s).read_line(&mut line).unwrap();
            let _ = write!(&s, "HTTP/1.0 200 OK\r\nContent-Length: 4\r\n\r\nnull");
            line
        });
        let r: Option<u8> = super::probe_get(&addr, "/link", [("iface", "{ab cd}&x")]).unwrap();
        assert_eq!(r, None);
        let line = server.join().unwrap();
        assert!(
            line.starts_with("GET /link?iface=%7Bab%20cd%7D%26x "),
            "{line}"
        );
    }
}
