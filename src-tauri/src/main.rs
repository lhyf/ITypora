#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod assets;
mod desktop;
mod export;
mod files;
mod menu;
mod settings;

use desktop::Desktop;
use serde_json::{json, Value};
use std::path::Path;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow as Window};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons as Buttons};

type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn updates(w: &Window) -> Result<Value> {
    let current = env!("CARGO_PKG_VERSION");
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(std::time::Duration::from_secs(15)))
        .build()
        .into();
    let result = agent
        .get("https://api.github.com/repos/lhyf/ITypora/releases/latest")
        .header("User-Agent", "ITypora")
        .header("Accept", "application/vnd.github+json")
        .call();
    let message = match result {
        Ok(mut res) => {
            let response: Value =
                serde_json::from_str(&res.body_mut().read_to_string().map_err(err)?)
                    .map_err(err)?;
            let tag = response["tag_name"]
                .as_str()
                .ok_or("无效的发布信息")?
                .trim_start_matches('v');
            let latest = semver::Version::parse(tag).map_err(err)?;
            if latest > semver::Version::parse(current).unwrap()
                && latest.pre.is_empty()
                && response["draft"] == false
                && response["prerelease"] == false
            {
                if w.dialog().message(format!("发现新版本 ITypora {latest}\n当前版本：{current}\n打开 GitHub 发布页，下载安装包后即可升级。"))
                    .title("检查更新").parent(w).buttons(Buttons::OkCancelCustom("打开下载页面".into(),"稍后再说".into())).blocking_show(){
                    open::that(format!("https://github.com/lhyf/ITypora/releases/tag/v{latest}")).map_err(err)?;
                }
                return Ok(Value::Null);
            }
            format!("当前已是最新版本\n当前版本：{current}\nGitHub 最新正式版：{latest}")
        }
        Err(ureq::Error::StatusCode(404)) => "暂时没有可用的正式版本".into(),
        Err(e) => format!("检查更新失败\n{e}"),
    };
    w.dialog()
        .message(message)
        .title("检查更新")
        .parent(w)
        .blocking_show();
    Ok(Value::Null)
}

fn preferences(w: &Window, state: &Desktop, operation: &str, payload: &Value) -> Result<Value> {
    let text = payload.as_str().unwrap_or_default();
    match operation {
        "theme-begin" => {
            let (folder, name) = if payload == true {
                let Some(file) = w
                    .dialog()
                    .file()
                    .set_parent(w)
                    .add_filter("Typora CSS 主题", &["css"])
                    .blocking_pick_file()
                else {
                    return Ok(Value::Null);
                };
                let path = file.into_path().map_err(err)?;
                (
                    path.parent().ok_or("主题目录无效")?.to_owned(),
                    Some(
                        path.file_name()
                            .ok_or("主题名无效")?
                            .to_string_lossy()
                            .into_owned(),
                    ),
                )
            } else {
                (state.settings.lock().unwrap().folder.clone(), None)
            };
            let mut db = state.lock();
            let e = db.editor(w)?;
            e.reader = Some(settings::ThemeReader::new(&folder)?);
            e.import = name.clone();
            return Ok(json!(name));
        }
        "theme-read" => {
            return state
                .lock()
                .editor(w)?
                .reader
                .as_mut()
                .ok_or("未选择主题目录")?
                .read(
                    payload["name"].as_str().ok_or("文件名无效")?,
                    payload["asset"] == true,
                    payload["optional"] == true,
                )
        }
        "theme-end" => {
            let mut db = state.lock();
            let e = db.editor(w)?;
            e.reader = None;
            e.import = None;
            return Ok(Value::Null);
        }
        "gallery" => {
            open::that("https://theme.typora.io/").map_err(err)?;
            return Ok(Value::Null);
        }
        _ => {}
    }
    let mut settings = state.settings.lock().unwrap();
    match operation {
        "get" => return Ok(settings.snapshot()),
        "folder-themes" => {
            open::that(&settings.folder).map_err(err)?;
            return Ok(Value::Null);
        }
        "save-preferences" => settings.save(payload)?,
        "refresh" => settings.refresh()?,
        "install" => {
            let name = state.lock().editor(w)?.import.take().ok_or("未选择主题")?;
            settings.install(&name, text)?;
        }
        "read-css" => {
            let mut reader = settings::ThemeReader::new(&settings.folder)?;
            return Ok(json!(reader.read("base.user.css", false, true)?["text"]
                .as_str()
                .unwrap_or_default()));
        }
        "save-css" => settings.custom_css(text)?,
        _ => return Err("无效操作".into()),
    }
    let result = settings.snapshot();
    drop(settings);
    w.app_handle()
        .emit(
            "preferences-changed",
            json!({"sender":w.label(),"snapshot":result,"refresh":operation!="save-preferences"}),
        )
        .map_err(err)?;
    Ok(result)
}

fn perform(w: Window, operation: &str, payload: Value) -> Result<Value> {
    let state = w.state::<Desktop>();
    if !state.lock().windows.contains_key(w.label()) {
        return Err("无法识别的编辑窗口".into());
    }
    #[cfg(feature = "integration")]
    if std::env::var_os("ITYPORA_SMOKE").is_some() {
        eprintln!("{} {operation}", w.label());
    }
    match operation {
        #[cfg(windows)]
        "copy-code" => {
            let code = payload.as_str().ok_or("无效的代码文本")?;
            clipboard_win::set_clipboard_string(code).map_err(err)?;
            Ok(Value::Null)
        }
        #[cfg(feature = "integration")]
        "smoke-log" if std::env::var_os("ITYPORA_SMOKE").is_some() => {
            eprintln!("WebView: {payload}");
            Ok(Value::Null)
        }
        #[cfg(feature = "integration")]
        "smoke-open" if std::env::var_os("ITYPORA_SMOKE").is_some() => {
            let second = state
                .root
                .parent()
                .ok_or("Missing fixture")?
                .join("Window.md");
            desktop::request(w.app_handle(), vec![second])?;
            Ok(Value::Null)
        }
        "initialize" => desktop::initialize(&w, &state),
        "ready" => {
            desktop::ready(&w, &state)?;
            #[cfg(feature = "integration")]
            if std::env::var_os("ITYPORA_SMOKE").is_some() {
                if let Err(error) = w.eval(include_str!("../../tests/native-smoke.js")) {
                    eprintln!("WebView test error: {error}");
                    w.app_handle().exit(1);
                }
            }
            Ok(Value::Null)
        }
        #[cfg(feature = "integration")]
        "smoke" if std::env::var_os("ITYPORA_SMOKE").is_some() => {
            use std::sync::atomic::{AtomicUsize, Ordering};
            static PASSED: AtomicUsize = AtomicUsize::new(0);
            if payload != "ok" {
                eprintln!("Smoke test failed: {payload}");
                w.app_handle().exit(1);
            } else if PASSED.fetch_add(1, Ordering::SeqCst) == 1 {
                w.app_handle().exit(0);
            }
            Ok(Value::Null)
        }
        "update" => desktop::update(&w, &state, &payload),
        "save" => desktop::save(&w, &state, payload == true),
        "open" => desktop::open(&w, &state, &payload),
        "new" => {
            desktop::create(w.app_handle(), Default::default(), None, None)?;
            Ok(Value::Null)
        }
        "folder" => desktop::folder(&w, &state),
        "close" => desktop::close(&w, &state),
        "menu" => menu::install(&w, &payload),
        "check-updates" => updates(&w),
        "export-target" => export::target(&w, &state, payload.as_str().ok_or("无效的导出类型")?),
        "export-write" => export::write(&w, &state, payload.as_str().ok_or("无效的导出内容")?),
        _ => preferences(&w, &state, operation, &payload),
    }
}

#[tauri::command]
async fn rpc(window: Window, operation: String, payload: Value) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || perform(window, &operation, payload))
        .await
        .map_err(err)?
}

fn receive(app: &AppHandle, paths: Vec<std::path::PathBuf>) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = desktop::request(&app, paths) {
            app.dialog().message(error).show(|_| {});
        }
    });
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            receive(app, desktop::arguments(args, Path::new(&cwd)))
        }))
        .plugin(tauri_plugin_dialog::init())
        .register_asynchronous_uri_scheme_protocol("itypora-asset", |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            let label = ctx.webview_label().to_string();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(assets::serve(&app, &label, req.uri()))
            });
        })
        .invoke_handler(tauri::generate_handler![
            rpc,
            export::print_data,
            export::print_ready
        ])
        .on_menu_event(menu::dispatch)
        .setup(|app| {
            app.manage(Desktop::new().map_err(std::io::Error::other)?);
            app.manage(export::PrintJobs::default());
            let app = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(message) = desktop::startup(&app) {
                    app.dialog().message(message).blocking_show();
                    app.exit(1);
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("ITypora startup failed")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                receive(
                    _app,
                    urls.iter().filter_map(|u| u.to_file_path().ok()).collect(),
                );
            }
        });
}
