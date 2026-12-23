use crate::{
    err,
    files::{self, Document},
    settings::{Settings, ThemeReader},
    Result,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};
use tauri::{
    AppHandle, DragDropEvent, Emitter, Manager, WebviewUrl, WebviewWindow as Window,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons as Buttons, MessageDialogResult as Answer,
};
use uuid::Uuid;

pub struct Editor {
    pub doc: Document,
    key: Option<PathBuf>,
    draft: PathBuf,
    ready: bool,
    allowed: HashSet<PathBuf>,
    error: Option<String>,
    pub export: Option<(String, PathBuf)>,
    pub reader: Option<ThemeReader>,
    pub import: Option<String>,
    #[cfg(target_os = "macos")]
    pub menu: Option<tauri::menu::Menu<tauri::Wry>>,
}

#[derive(Default)]
pub struct Registry {
    pub windows: HashMap<String, Editor>,
    pub active: String,
    recent: Vec<PathBuf>,
    startup: Option<Vec<PathBuf>>,
}
impl Registry {
    fn owner(&self, path: &Path) -> Option<String> {
        let key = files::key(path);
        self.windows.iter().find_map(|(label, e)| {
            (e.key.as_ref() == Some(&key) || e.doc.path.as_deref() == Some(path))
                .then(|| label.clone())
        })
    }
    pub fn editor(&mut self, w: &Window) -> Result<&mut Editor> {
        self.windows
            .get_mut(w.label())
            .ok_or_else(|| "该窗口已关闭".into())
    }
    pub fn snapshot(&self, w: &Window) -> Value {
        let doc = &self.windows[w.label()].doc;
        json!({"path":doc.path,"content":doc.content,"dirty":doc.dirty,"recent":self.recent})
    }
}
pub struct Desktop {
    pub root: PathBuf,
    pub settings: Mutex<Settings>,
    pub registry: Mutex<Registry>,
}
impl Desktop {
    pub fn new() -> Result<Self> {
        let config = dirs::config_dir().ok_or("无法确定配置目录")?;
        let root = if config.join("itypora").is_dir() {
            config.join("itypora")
        } else {
            config.join("ITypora")
        };
        // Never point automated runs at a user's real documents or preferences.
        #[cfg(any(debug_assertions, feature = "integration"))]
        let root = std::env::var_os("ITYPORA_TEST_USER_DATA")
            .map(PathBuf::from)
            .unwrap_or(root);
        let settings = Settings::load(root.clone())?;
        let recent = files::read_json(&root.join("recent.json"))
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default()
            .iter()
            .filter_map(Value::as_str)
            .take(12)
            .map(PathBuf::from)
            .collect();
        let startup = Some(arguments(
            std::env::args(),
            &std::env::current_dir().map_err(err)?,
        ));
        Ok(Self {
            root,
            settings: Mutex::new(settings),
            registry: Mutex::new(Registry {
                recent,
                startup,
                ..Default::default()
            }),
        })
    }
    pub fn lock(&self) -> MutexGuard<'_, Registry> {
        self.registry.lock().unwrap()
    }
    fn remember(&self, app: &AppHandle, path: PathBuf) -> Result<()> {
        let recent = {
            let mut db = self.lock();
            let key = files::key(&path);
            db.recent.retain(|p| files::key(p) != key);
            db.recent.insert(0, path);
            db.recent.truncate(12);
            files::write_json(&self.root.join("recent.json"), &db.recent)?;
            db.recent.clone()
        };
        app.emit("recent-changed", recent).map_err(err)
    }
}

pub fn arguments(args: impl IntoIterator<Item = String>, cwd: &Path) -> Vec<PathBuf> {
    args.into_iter()
        .skip(1)
        .filter_map(|a| files::argument(&a, cwd))
        .collect()
}

fn focus(app: &AppHandle, label: &str) {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

pub fn request(app: &AppHandle, paths: Vec<PathBuf>) -> Result<()> {
    let state = app.state::<Desktop>();
    if paths.is_empty() {
        let active = state.lock().active.clone();
        focus(app, &active);
    }
    for path in paths {
        if !files::supported(&path) {
            continue;
        }
        let mut db = state.lock();
        if let Some(startup) = db.startup.as_mut() {
            startup.push(path);
            continue;
        }
        if let Some(existing) = db.owner(&path) {
            drop(db);
            focus(app, &existing);
            continue;
        }
        let active = db.active.clone();
        if let Some(e) = db
            .windows
            .get_mut(&active)
            .filter(|e| e.ready && e.doc.blank())
        {
            e.allowed.insert(path.clone());
            drop(db);
            if let Some(w) = app.get_webview_window(&active) {
                w.emit_to(active.as_str(), "open-file", &path)
                    .map_err(err)?;
                focus(app, &active);
                continue;
            }
        } else {
            drop(db)
        }
        match Document::open(path.clone()) {
            Ok(doc) => {
                create(app, doc, None, None)?;
                state.remember(app, path)?;
            }
            Err(message) => create(
                app,
                Document::default(),
                None,
                Some(format!("无法打开 {}：{message}", path.display())),
            )?,
        }
    }
    Ok(())
}

pub fn startup(app: &AppHandle) -> Result<()> {
    let state = app.state::<Desktop>();
    let matcher = regex::Regex::new(r"^recovery(?:-[0-9a-f-]{36})?\.json$").unwrap();
    for item in fs::read_dir(&state.root).map_err(err)?.flatten() {
        if !matcher.is_match(&item.file_name().to_string_lossy()) {
            continue;
        }
        let Some(doc) = files::read_json(&item.path())
            .and_then(|v| serde_json::from_value::<Document>(v).ok())
            .filter(|d| d.dirty)
        else {
            continue;
        };
        let description = doc
            .path
            .as_deref()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| doc.content.chars().take(120).collect());
        let answer = app
            .dialog()
            .message(format!("发现上次未保存的文档\n{description}"))
            .buttons(Buttons::OkCancelCustom(
                "恢复草稿".into(),
                "丢弃草稿".into(),
            ))
            .blocking_show_with_result();
        if answer == Answer::Custom("丢弃草稿".into()) {
            fs::remove_file(item.path()).map_err(err)?;
        } else {
            create(app, doc, Some(item.path()), None)?;
        }
    }
    let paths = state.lock().startup.take().unwrap_or_default();
    request(app, paths)?;
    if state.lock().windows.is_empty() {
        create(app, Document::default(), None, None)?;
    }
    Ok(())
}

pub fn create(
    app: &AppHandle,
    doc: Document,
    draft: Option<PathBuf>,
    error: Option<String>,
) -> Result<()> {
    let state = app.state::<Desktop>();
    let id = Uuid::new_v4();
    let label = format!("editor-{id}");
    let previous = {
        let mut db = state.lock();
        if let Some(existing) = doc.path.as_ref().and_then(|p| db.owner(p)) {
            drop(db);
            focus(app, &existing);
            return Ok(());
        }
        let draft = draft.unwrap_or_else(|| {
            let first = state.root.join("recovery.json");
            if db.windows.values().any(|e| e.draft == first) {
                state.root.join(format!("recovery-{id}.json"))
            } else {
                first
            }
        });
        db.windows.insert(
            label.clone(),
            Editor {
                key: doc.path.as_deref().map(files::key),
                doc,
                draft,
                error,
                ready: false,
                allowed: HashSet::new(),
                reader: None,
                import: None,
                export: None,
                #[cfg(target_os = "macos")]
                menu: None,
            },
        );
        std::mem::replace(&mut db.active, label.clone())
    };
    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title("ITypora")
        .inner_size(1000., 800.)
        .min_inner_size(620., 420.)
        .visible(false)
        .on_navigation(|url| {
            matches!(
                (url.scheme(), url.host_str()),
                ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
            ) && matches!(url.path(), "/" | "/index.html")
        })
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_document_title_changed(|w, title| {
            let _ = w.set_title(&title);
        });
    if let Some(prev) = app.get_webview_window(&previous) {
        if let (Ok(pos), Ok(size), Ok(scale), Ok(Some(mon))) = (
            prev.outer_position(),
            prev.inner_size(),
            prev.scale_factor(),
            prev.current_monitor(),
        ) {
            let area = mon.work_area();
            let offset = |v: i32, min: i32, total: u32, len: u32| {
                let next = v + (30. * scale) as i32;
                (if next > min + total.saturating_sub(len) as i32 {
                    min
                } else {
                    next.max(min)
                }) as f64
                    / scale
            };
            builder = builder
                .position(
                    offset(pos.x, area.position.x, area.size.width, size.width),
                    offset(pos.y, area.position.y, area.size.height, size.height),
                )
                .inner_size(size.width as f64 / scale, size.height as f64 / scale);
        }
    }
    #[cfg(feature = "integration")]
    if std::env::var_os("ITYPORA_SMOKE").is_some() {
        eprintln!("Creating native window {label}");
        builder=builder.initialization_script(r#"
          const reportSmokeError = message => window.__TAURI_INTERNALS__.invoke('rpc',{operation:'smoke-log',payload:String(message)});
          window.addEventListener('error',event=>reportSmokeError(event.message));
          window.addEventListener('unhandledrejection',event=>reportSmokeError(event.reason));
          window.addEventListener('load',()=>{
            reportSmokeError('WebView loaded');
            setTimeout(()=>reportSmokeError(document.querySelector('#toast')?.textContent || 'waiting for editor'),15000);
          });
        "#);
    }
    let win = builder.build().map_err(|e| {
        state.lock().windows.remove(&label);
        err(e)
    })?;
    let handle = app.clone();
    win.on_window_event(move |event| {
        let state = handle.state::<Desktop>();
        match event {
            WindowEvent::CloseRequested { api, .. } => {
                let ready = state.lock().windows.get(&label).is_some_and(|e| e.ready);
                if ready {
                    api.prevent_close();
                    let _ = handle.emit_to(label.as_str(), "action", "close");
                }
            }
            WindowEvent::Destroyed => {
                let mut db = state.lock();
                db.windows.remove(&label);
                if db.active == label {
                    db.active = db.windows.keys().next().cloned().unwrap_or_default();
                }
            }
            WindowEvent::Focused(true) => {
                state.lock().active = label.clone();
                #[cfg(target_os = "macos")]
                {
                    let menu = state
                        .lock()
                        .windows
                        .get(&label)
                        .and_then(|e| e.menu.clone());
                    if let Some(menu) = menu {
                        let _ = handle.set_menu(menu);
                    }
                }
            }
            WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
                if paths.len() != 1 || !files::supported(&paths[0]) {
                    let _ = handle.emit_to(
                        label.as_str(),
                        "drop-error",
                        "请拖入一个本地 Markdown 或文本文件（.md、.markdown、.mdown、.txt）。",
                    );
                } else {
                    if let Some(e) = state.lock().windows.get_mut(&label) {
                        e.allowed.insert(paths[0].clone());
                    }
                    let _ = handle.emit_to(label.as_str(), "open-file", &paths[0]);
                }
            }
            _ => {}
        }
    });
    win.show().map_err(err)?;
    let _ = win.set_focus();
    Ok(())
}

pub fn initialize(w: &Window, state: &Desktop) -> Result<Value> {
    let mut result = state.settings.lock().unwrap().snapshot();
    let mut db = state.lock();
    result["openError"] = json!(db.editor(w)?.error.take());
    result
        .as_object_mut()
        .unwrap()
        .extend(db.snapshot(w).as_object().unwrap().clone());
    result["assetBase"] = json!(crate::assets::base(w.label()));
    result["platform"] = json!(if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    });
    Ok(result)
}

pub fn ready(w: &Window, state: &Desktop) -> Result<Value> {
    state.lock().editor(w)?.ready = true;
    Ok(Value::Null)
}
pub fn update(w: &Window, state: &Desktop, payload: &Value) -> Result<Value> {
    let content = payload["content"].as_str().ok_or("无效的文档内容")?;
    if content.len() > files::MAX_DOCUMENT * 2 {
        return Err("文档过大，无法保存草稿".into());
    }
    let mut db = state.lock();
    let e = db.editor(w)?;
    let dirty = payload["dirty"].as_bool().ok_or("无效的文档状态")?;
    if e.doc.content != content || dirty != e.doc.dirty {
        e.doc.content = content.into();
        e.doc.dirty = dirty;
        e.doc.checkpoint(&e.draft)?;
    }
    Ok(Value::Null)
}

pub fn save(w: &Window, state: &Desktop, save_as: bool) -> Result<Value> {
    let doc = state.lock().editor(w)?.doc.clone();
    let path = if let Some(target) = doc.path.clone().filter(|_| !save_as) {
        target
    } else {
        let mut dialog = w
            .dialog()
            .file()
            .set_parent(w)
            .set_title("保存 Markdown")
            .add_filter("Markdown", &["md", "markdown"]);
        if let Some(ref path) = doc.path {
            dialog = dialog
                .set_directory(path.parent().unwrap())
                .set_file_name(path.file_name().unwrap().to_string_lossy());
        } else {
            dialog = dialog.set_file_name("未命名.md");
        }
        let Some(file) = dialog.blocking_save_file() else {
            return Ok(Value::Null);
        };
        file.into_path().map_err(err)?
    };
    if doc.conflict(&path)? {
        let choice=w.dialog().message("磁盘上的文件已被其他程序修改或删除。\n覆盖会替换外部修改。你也可以取消后另存为新文件。").parent(w)
            .buttons(Buttons::OkCancelCustom("取消".into(),"覆盖保存".into())).blocking_show_with_result();
        if choice != Answer::Custom("覆盖保存".into()) {
            return Ok(Value::Null);
        }
    }
    {
        let mut db = state.lock();
        if db.owner(&path).is_some_and(|label| label != w.label()) {
            return Err("该文件已在另一个窗口打开，请选择其他保存位置。".into());
        }
        let e = db.editor(w)?;
        files::write(&path, doc.content.as_bytes())?;
        e.key = Some(files::key(&path));
        e.doc.path = Some(path.clone());
        e.doc.disk_content = doc.content;
        e.doc.dirty = e.doc.content != e.doc.disk_content;
        e.doc.checkpoint(&e.draft)?;
    }
    state.remember(w.app_handle(), path)?;
    Ok(state.lock().snapshot(w))
}
fn can_replace(w: &Window, state: &Desktop) -> Result<bool> {
    if !state.lock().editor(w)?.doc.dirty {
        return Ok(true);
    }
    let result = w
        .dialog()
        .message("要保存当前文档的修改吗？")
        .parent(w)
        .buttons(Buttons::YesNoCancelCustom(
            "保存".into(),
            "不保存".into(),
            "取消".into(),
        ))
        .blocking_show_with_result();
    if result == Answer::Yes || result == Answer::Custom("保存".into()) {
        return Ok(!save(w, state, false)?.is_null());
    }
    Ok(result == Answer::No || result == Answer::Custom("不保存".into()))
}
pub fn close(w: &Window, state: &Desktop) -> Result<Value> {
    if can_replace(w, state)? {
        {
            let mut db = state.lock();
            let e = db.editor(w)?;
            e.doc.dirty = false;
            e.doc.checkpoint(&e.draft)?;
        }
        w.destroy().map_err(err)?;
    }
    Ok(Value::Null)
}

pub fn open(w: &Window, state: &Desktop, value: &Value) -> Result<Value> {
    let path = if let Some(name) = value.as_str() {
        let path = PathBuf::from(name);
        let mut db = state.lock();
        if !db.recent.contains(&path) && !db.editor(w)?.allowed.contains(&path) {
            return Err("请通过文件选择器打开文档。".into());
        }
        path
    } else {
        let Some(file) = w
            .dialog()
            .file()
            .set_parent(w)
            .add_filter("Markdown / 文本", &["md", "markdown", "mdown", "txt"])
            .blocking_pick_file()
        else {
            return Ok(Value::Null);
        };
        file.into_path().map_err(err)?
    };
    let existing = state.lock().owner(&path);
    if let Some(ref label) = existing {
        if label != w.label() || !value.is_null() {
            focus(w.app_handle(), label);
            return Ok(Value::Null);
        }
        if !can_replace(w, state)? {
            return Ok(Value::Null);
        }
    }
    let doc = Document::open(path.clone())?;
    let mut db = state.lock();
    if let Some(other) = db.owner(&path).filter(|other| other != w.label()) {
        drop(db);
        focus(w.app_handle(), &other);
        return Ok(Value::Null);
    }
    let e = db.editor(w)?;
    let reuse = existing.is_some() || e.doc.blank();
    if reuse {
        e.key = Some(files::key(&path));
        e.doc = doc;
        e.doc.checkpoint(&e.draft)?;
        drop(db);
    } else {
        drop(db);
        create(w.app_handle(), doc, None, None)?;
    }
    state.remember(w.app_handle(), path)?;
    Ok(if reuse {
        state.lock().snapshot(w)
    } else {
        Value::Null
    })
}

pub fn folder(w: &Window, state: &Desktop) -> Result<Value> {
    let Some(folder) = w.dialog().file().set_parent(w).blocking_pick_folder() else {
        return Ok(Value::Null);
    };
    let root = folder.into_path().map_err(err)?;
    let files = files::list(&root)?;
    state.lock().editor(w)?.allowed.extend(
        files
            .iter()
            .filter_map(|f| f["path"].as_str().map(PathBuf::from)),
    );
    Ok(json!({"root":root,"files":files}))
}
