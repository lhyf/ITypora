use crate::{desktop::Desktop, err, files, Result};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::{mpsc, Mutex},
    time::Duration,
};
use tauri::{Manager, WebviewUrl, WebviewWindow as Window, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;

pub fn target(w: &Window, state: &Desktop, kind: &str) -> Result<Value> {
    let extensions: &[&str] = match kind {
        "html" => &["html", "htm"],
        "pdf" => &["pdf"],
        _ => return Err("无效的导出类型".into()),
    };
    #[cfg(feature = "integration")]
    if std::env::var_os("ITYPORA_TEST_USER_DATA").is_some() {
        let path = state.root.join(format!("export.{kind}"));
        state.lock().editor(w)?.export = Some((kind.into(), path.clone()));
        return Ok(json!(path));
    }
    let doc = state.lock().editor(w)?.doc.path.clone();
    let stem = doc
        .as_ref()
        .and_then(|p| p.file_stem())
        .and_then(|s| s.to_str())
        .unwrap_or("未命名");
    let mut dialog = w
        .dialog()
        .file()
        .set_parent(w)
        .add_filter(kind.to_uppercase(), extensions)
        .set_title(format!("导出 {}", kind.to_uppercase()))
        .set_file_name(format!("{stem}.{kind}"));
    if let Some(dir) = doc.as_ref().and_then(|p| p.parent()) {
        dialog = dialog.set_directory(dir)
    }
    let file = dialog
        .blocking_save_file()
        .map(|p| p.into_path().map_err(err))
        .transpose()?;
    state.lock().editor(w)?.export = file.clone().map(|path| (kind.to_string(), path));
    Ok(json!(file))
}

pub fn write(w: &Window, state: &Desktop, html: &str) -> Result<Value> {
    if html.len() > 512 * 1024 * 1024 {
        return Err("导出内容过大".into());
    }
    let (doc, (kind, path)) = {
        let mut db = state.lock();
        let e = db.editor(w)?;
        (e.doc.path.clone(), e.export.take().ok_or("请选择导出路径")?)
    };
    let html = crate::assets::embed(doc.as_deref(), w.label(), html)?;
    if kind == "pdf" {
        pdf(w, html, &path)?;
    } else {
        files::write(&path, html.as_bytes())?;
    }
    Ok(json!(path))
}

struct PrintJob {
    html: Option<String>,
    ready: mpsc::Sender<()>,
}
#[derive(Default)]
pub struct PrintJobs(Mutex<HashMap<String, PrintJob>>);
#[tauri::command]
pub fn print_data(window: Window, jobs: tauri::State<PrintJobs>) -> Result<String> {
    jobs.0
        .lock()
        .unwrap()
        .get_mut(window.label())
        .and_then(|job| job.html.take())
        .ok_or_else(|| "打印任务不存在".into())
}
#[tauri::command]
pub fn print_ready(window: Window, jobs: tauri::State<PrintJobs>) -> Result<()> {
    jobs.0
        .lock()
        .unwrap()
        .get(window.label())
        .ok_or("打印任务不存在")?
        .ready
        .send(())
        .map_err(err)
}

fn pdf(w: &Window, html: String, path: &Path) -> Result<()> {
    let label = format!("print-{}", uuid::Uuid::new_v4());
    let jobs = w.state::<PrintJobs>();
    let (tx, rx) = mpsc::channel();
    jobs.0.lock().unwrap().insert(
        label.clone(),
        PrintJob {
            html: Some(html),
            ready: tx,
        },
    );
    let printer =
        WebviewWindowBuilder::new(w.app_handle(), &label, WebviewUrl::App("print.html".into()))
            .visible(false)
            .inner_size(1000., 1400.)
            .on_navigation(|url| {
                url.path() == "/print.html"
                    && matches!(url.host_str(), Some("localhost" | "tauri.localhost"))
            })
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            .build();
    let result = printer.map_err(err).and_then(|printer| {
        let printed = rx
            .recv_timeout(Duration::from_secs(60))
            .map_err(err)
            .and_then(|_| {
                let dir = tempfile::tempdir().map_err(err)?;
                let target = dir.path().join("document.pdf");
                print_to_file(&printer, &target)?;
                let bytes = std::fs::read(target).map_err(err)?;
                if !bytes.starts_with(b"%PDF-") {
                    return Err("未能生成有效的 PDF".into());
                }
                files::write(path, &bytes)
            });
        let _ = printer.destroy();
        printed
    });
    jobs.0.lock().unwrap().remove(&label);
    result
}

#[cfg(windows)]
fn print_to_file(printer: &Window, target: &Path) -> Result<()> {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{ICoreWebView2Environment6, ICoreWebView2_7},
        PrintToPdfCompletedHandler,
    };
    use windows::core::{Interface, HSTRING};
    let (tx, rx) = mpsc::channel();
    let output = HSTRING::from(target.as_os_str());
    printer
        .with_webview(move |view| {
            let complete = tx.clone();
            // WebView2 COM interfaces must be used on the window's own GUI thread.
            let start = || unsafe {
                let webview: ICoreWebView2_7 = view.controller().CoreWebView2()?.cast()?;
                let env: ICoreWebView2Environment6 = view.environment().cast()?;
                let config = env.CreatePrintSettings()?;
                config.SetShouldPrintBackgrounds(true)?;
                config.SetPageWidth(210.0 / 25.4)?;
                config.SetPageHeight(297.0 / 25.4)?;
                let handler =
                    PrintToPdfCompletedHandler::create(Box::new(move |status, success| {
                        let _ = complete.send(status.map_err(err).and_then(|_| {
                            if success {
                                Ok(())
                            } else {
                                Err("打印 PDF 失败".into())
                            }
                        }));
                        Ok(())
                    }));
                webview.PrintToPdf(&output, &config, &handler)
            };
            if let Err(error) = start() {
                let _ = tx.send(Err(err(error)));
            }
        })
        .map_err(err)?;
    rx.recv_timeout(Duration::from_secs(120)).map_err(err)?
}

#[cfg(target_os = "linux")]
fn print_to_file(printer: &Window, target: &Path) -> Result<()> {
    use webkit2gtk::{PrintOperation, PrintOperationExt};
    let (tx, rx) = mpsc::channel();
    let uri = url::Url::from_file_path(target).map_err(|_| "导出路径无效")?;
    printer
        .with_webview(move |view| {
            let settings = gtk::PrintSettings::new();
            settings.set_printer("Print to File");
            settings.set("output-file-format", Some("pdf"));
            settings.set("output-uri", Some(uri.as_str()));
            let operation = PrintOperation::new(&view.inner());
            operation.set_print_settings(&settings);
            let failed = tx.clone();
            operation.connect_failed(move |_, e| {
                let _ = failed.send(Err(err(e)));
            });
            operation.connect_finished(move |_| {
                let _ = tx.send(Ok(()));
            });
            operation.print();
        })
        .map_err(err)?;
    rx.recv_timeout(Duration::from_secs(120)).map_err(err)?
}

#[cfg(target_os = "macos")]
fn print_to_file(printer: &Window, target: &Path) -> Result<()> {
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::{NSPrintInfo, NSPrintJobSavingURL, NSPrintSaveJob};
    use objc2_foundation::{NSSize, NSString, NSURL};
    use objc2_web_kit::WKWebView;
    let (tx, rx) = mpsc::channel();
    let output = target.to_string_lossy().into_owned();
    // Tauri owns the WKWebView and runs this closure on its AppKit thread.
    printer
        .with_webview(move |view| unsafe {
            let webview = &*view.inner().cast::<WKWebView>();
            let info = NSPrintInfo::new();
            info.setPaperSize(NSSize::new(595.28, 841.89));
            info.setJobDisposition(NSPrintSaveJob);
            let url = NSURL::fileURLWithPath(&NSString::from_str(&output));
            info.dictionary()
                .setObject_forKey(&url, ProtocolObject::from_ref(NSPrintJobSavingURL));
            let operation = webview.printOperationWithPrintInfo(&info);
            operation.setShowsPrintPanel(false);
            operation.setShowsProgressPanel(false);
            let _ = tx.send(operation.runOperation());
        })
        .map_err(err)?;
    if rx.recv_timeout(Duration::from_secs(120)).map_err(err)? {
        Ok(())
    } else {
        Err("打印 PDF 失败".into())
    }
}
