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
    ready: mpsc::Sender<usize>,
}
#[derive(Default)]
pub struct PrintJobs(Mutex<HashMap<String, PrintJob>>);
#[tauri::command]
pub fn print_data(window: Window, jobs: tauri::State<PrintJobs>) -> Result<String> {
    #[cfg(feature = "integration")]
    eprintln!("Print view loaded");
    jobs.0
        .lock()
        .unwrap()
        .get_mut(window.label())
        .and_then(|job| job.html.take())
        .ok_or_else(|| "打印任务不存在".into())
}
#[tauri::command]
pub fn print_ready(window: Window, jobs: tauri::State<PrintJobs>, pages: usize) -> Result<()> {
    #[cfg(feature = "integration")]
    eprintln!("Print view ready ({pages} pages)");
    jobs.0
        .lock()
        .unwrap()
        .get(window.label())
        .ok_or("打印任务不存在")?
        .ready
        .send(pages)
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
    let (width, height) = if cfg!(target_os = "macos") {
        (595., 842.)
    } else {
        (1000., 1400.)
    };
    let printer =
        WebviewWindowBuilder::new(w.app_handle(), &label, WebviewUrl::App("print.html".into()))
            .visible(false)
            .inner_size(width, height)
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
            .and_then(|pages| {
                let dir = tempfile::tempdir().map_err(err)?;
                let target = dir.path().join("document.pdf");
                print_to_file(&printer, &target, pages)?;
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
fn print_to_file(printer: &Window, target: &Path, _pages: usize) -> Result<()> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows::core::HSTRING;

    // WebView2's basic PrintToPdf settings omit the heading outline. Use the
    // same Chromium print options as 0.4.7, locally on the isolated print view.
    let options = json!({
        "paperWidth":210.0/25.4, "paperHeight":297.0/25.4,
        "printBackground":true, "preferCSSPageSize":true,
        "generateDocumentOutline":true, "generateTaggedPDF":true
    });
    let (tx, rx) = mpsc::channel();
    printer
        .with_webview(move |view| {
            let complete = tx.clone();
            // COM calls run on the WebView's GUI thread. Decode and write on the worker.
            let start = || unsafe {
                let webview = view.controller().CoreWebView2()?;
                let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                    move |status, value| {
                        let _ = complete.send(status.map(|_| value).map_err(err));
                        Ok(())
                    },
                ));
                webview.CallDevToolsProtocolMethod(
                    &HSTRING::from("Page.printToPDF"),
                    &HSTRING::from(options.to_string()),
                    &handler,
                )
            };
            if let Err(error) = start() {
                let _ = tx.send(Err(err(error)));
            }
        })
        .map_err(err)?;
    let body = rx.recv_timeout(Duration::from_secs(120)).map_err(err)??;
    let result: Value = serde_json::from_str(&body).map_err(err)?;
    let bytes = STANDARD
        .decode(result["data"].as_str().ok_or("WebView2 未返回 PDF 数据")?)
        .map_err(err)?;
    std::fs::write(target, bytes).map_err(err)
}

#[cfg(target_os = "linux")]
fn print_to_file(printer: &Window, target: &Path, _pages: usize) -> Result<()> {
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
fn print_to_file(printer: &Window, target: &Path, pages: usize) -> Result<()> {
    use block2::RcBlock;
    use objc2::{AllocAnyThread, MainThreadMarker};
    use objc2_foundation::{NSData, NSError, NSPoint, NSRect, NSSize};
    use objc2_pdf_kit::PDFDocument;
    use objc2_web_kit::{WKPDFConfiguration, WKWebView};

    // Capture on the WKWebView's main thread. Only byte buffers cross to
    // the PDFKit worker. No printer, modal panel or nested event loop is needed.
    let document = unsafe { PDFDocument::new() };
    for page in 0..pages {
        let (tx, rx) = mpsc::channel();
        printer
            .with_webview(move |view| unsafe {
                let webview = &*view.inner().cast::<WKWebView>();
                let config = WKPDFConfiguration::new(
                    MainThreadMarker::new().expect("WKWebView requires the main thread"),
                );
                config.setRect(NSRect::new(
                    NSPoint::new(page as f64 * 595., 0.),
                    NSSize::new(595., 842.),
                ));
                let callback = RcBlock::new(move |data: *mut NSData, _error: *mut NSError| {
                    let bytes = data.as_ref().map(|d| d.to_vec());
                    let _ = tx.send(bytes);
                });
                webview.createPDFWithConfiguration_completionHandler(Some(&config), &callback);
            })
            .map_err(err)?;
        let bytes = rx
            .recv_timeout(Duration::from_secs(60))
            .map_err(err)?
            .ok_or("无法生成 PDF 页面")?;
        let data = NSData::with_bytes(&bytes);
        unsafe {
            let pdf = PDFDocument::initWithData(PDFDocument::alloc(), &data)
                .ok_or("无法读取 PDF 页面")?;
            let sheet = pdf.pageAtIndex(0).ok_or("PDF 页面为空")?;
            document.insertPage_atIndex(&sheet, page);
        }
    }
    let bytes = unsafe { document.dataRepresentation() }.ok_or("无法写入 PDF")?;
    std::fs::write(target, bytes.to_vec()).map_err(err)
}
