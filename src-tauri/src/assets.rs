use crate::{desktop::Desktop, files, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use percent_encoding::percent_decode_str;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};
use tauri::{http::Response, Manager};

pub fn base(label: &str) -> String {
    if cfg!(windows) {
        format!("http://itypora-asset.localhost/{label}/?/")
    } else {
        format!("itypora-asset://localhost/{label}/?/")
    }
}

fn read(doc: Option<&Path>, query: &str) -> Option<(String, Vec<u8>)> {
    let raw = percent_decode_str(query).decode_utf8().ok()?;
    let path = if raw.to_ascii_lowercase().starts_with("file:") {
        url::Url::parse(&raw).ok()?.to_file_path().ok()?
    } else {
        let p = PathBuf::from(raw.as_ref());
        if p.is_absolute() {
            p
        } else {
            doc?.parent()?.join(p)
        }
    }
    .canonicalize()
    .ok()?;
    let ext = files::extension(&path);
    let mime = match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg".to_string(),
        "png" | "gif" | "webp" | "avif" => format!("image/{ext}"),
        _ => return None,
    };
    Some((mime, files::read_limited(&path, 20 * 1024 * 1024).ok()?))
}

pub fn serve(app: &tauri::AppHandle, label: &str, uri: &tauri::http::Uri) -> Response<Vec<u8>> {
    let lookup = || {
        if uri.path() != format!("/{label}/") {
            return None;
        }
        let doc = app
            .state::<Desktop>()
            .lock()
            .windows
            .get(label)?
            .doc
            .path
            .clone();
        read(doc.as_deref(), uri.query()?.strip_prefix('/')?)
    };
    if let Some((mime, data)) = lookup() {
        Response::builder()
            .header("Content-Type", mime)
            .header("Cache-Control", "no-store")
            .body(data)
            .unwrap()
    } else {
        Response::builder().status(404).body(vec![]).unwrap()
    }
}

pub fn embed(doc: Option<&Path>, label: &str, html: &str) -> Result<String> {
    let prefix = base(label);
    let pattern =
        regex::Regex::new(&format!(r#"\ssrc="{}([^"]*)""#, regex::escape(&prefix))).unwrap();
    let mut urls = HashMap::new();
    let mut output = String::new();
    let mut offset = 0;
    for capture in pattern.captures_iter(html) {
        let part = capture.get(0).unwrap();
        let src = capture.get(1).unwrap().as_str();
        let url = urls.entry(src).or_insert_with(|| {
            read(doc, &src.replace("&amp;", "&"))
                .map(|(mime, bytes)| format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
                .unwrap_or_else(|| src.into())
        });
        output.push_str(&html[offset..part.start()]);
        output.push_str(" src=\"");
        output.push_str(url);
        output.push('"');
        if output.len() > 512 * 1024 * 1024 {
            return Err("导出内容过大".into());
        }
        offset = part.end();
    }
    output.push_str(&html[offset..]);
    Ok(output)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn images_use_their_own_document_directory() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("child")).unwrap();
        let doc = root.path().join("child/doc.md");
        std::fs::write(root.path().join("a & b.png"), b"image").unwrap();
        let html = format!(r#"<img src="{}../a%20&amp;%20b.png">"#, base("one"));
        assert_eq!(embed(Some(&doc), "two", &html).unwrap(), html);
        assert_eq!(
            embed(Some(&doc), "one", &html).unwrap(),
            r#"<img src="data:image/png;base64,aW1hZ2U=">"#
        );
        assert!(read(Some(&doc), "../file.md").is_none());
    }
}
