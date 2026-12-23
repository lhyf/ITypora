use crate::Result;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

pub const MAX_DOCUMENT: usize = 10 * 1024 * 1024;

pub fn extension(path: &Path) -> String {
    path.extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase()
}

pub fn supported(path: &Path) -> bool {
    path.is_absolute()
        && matches!(
            extension(path).as_str(),
            "md" | "markdown" | "mdown" | "txt"
        )
}

// Resolve aliases for comparisons only. Keep the user's spelling for links, titles and saves.
pub fn key(path: &Path) -> PathBuf {
    let resolved = path.canonicalize().unwrap_or_else(|_| path.to_owned());
    #[cfg(windows)]
    let resolved = PathBuf::from(resolved.to_string_lossy().to_lowercase());
    resolved
}

pub fn argument(value: &str, cwd: &Path) -> Option<PathBuf> {
    if value.starts_with('-') {
        return None;
    }
    let path = if value.starts_with("file:") {
        url::Url::parse(value).ok()?.to_file_path().ok()?
    } else {
        cwd.join(value)
    };
    supported(&path).then_some(path)
}

pub fn read_limited(path: &Path, limit: usize) -> io::Result<Vec<u8>> {
    let meta = fs::metadata(path)?;
    if !meta.is_file() || meta.len() > limit as u64 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "文件类型或大小超出限制",
        ));
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    fs::File::open(path)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "文件过大"));
    }
    Ok(bytes)
}

pub fn read_document(path: &Path) -> Result<String> {
    let bytes = read_limited(path, MAX_DOCUMENT).map_err(|e| match e.kind() {
        io::ErrorKind::InvalidData => "仅支持 10 MB 以内的文本文件。".to_string(),
        _ => e.to_string(),
    })?;
    if bytes.contains(&0) {
        return Err("暂不支持二进制或 UTF-16 文件，请转换为 UTF-8。".into());
    }
    String::from_utf8(bytes).map_err(|_| "文件不是有效的 UTF-8 文本。".into())
}

pub fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut tmp =
        NamedTempFile::new_in(path.parent().ok_or("文件路径无效")?).map_err(crate::err)?;
    if let Ok(meta) = fs::metadata(path) {
        tmp.as_file()
            .set_permissions(meta.permissions())
            .map_err(crate::err)?;
    }
    tmp.write_all(bytes).map_err(crate::err)?;
    tmp.as_file().sync_all().map_err(crate::err)?;
    tmp.persist(path).map_err(crate::err)?;
    Ok(())
}

pub fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

pub fn write_json(path: &Path, value: &impl Serialize) -> Result<()> {
    write(path, &serde_json::to_vec(value).map_err(crate::err)?)
}

pub fn list(root: &Path) -> Result<Vec<Value>> {
    fn walk(dir: &Path, root: &Path, depth: usize, entries: &mut Vec<Value>) -> io::Result<()> {
        if depth > 8 {
            return Ok(());
        }
        for item in fs::read_dir(dir)? {
            if entries.len() >= 500 {
                break;
            }
            let item = item?;
            let name = item.file_name();
            if name.to_string_lossy().starts_with('.') || name == "node_modules" {
                continue;
            }
            let kind = item.file_type()?;
            if kind.is_dir() {
                walk(&item.path(), root, depth + 1, entries)?;
            } else if kind.is_file()
                && matches!(
                    extension(&item.path()).as_str(),
                    "md" | "markdown" | "mdown"
                )
            {
                entries.push(
                    json!({"path":item.path(),"name":item.path().strip_prefix(root).unwrap()}),
                );
            }
        }
        Ok(())
    }
    let mut entries = vec![];
    walk(root, root, 0, &mut entries).map_err(crate::err)?;
    entries.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(entries)
}

// Keep the 0.4.7 recovery format, including the last known disk contents for conflict detection.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    pub path: Option<PathBuf>,
    pub content: String,
    #[serde(default)]
    pub disk_content: String,
    pub dirty: bool,
}

impl Document {
    pub fn open(path: PathBuf) -> Result<Self> {
        let content = read_document(&path)?;
        Ok(Self {
            path: Some(path),
            disk_content: content.clone(),
            content,
            dirty: false,
        })
    }
    pub fn blank(&self) -> bool {
        self.path.is_none() && !self.dirty && self.content.is_empty()
    }
    pub fn conflict(&self, target: &Path) -> Result<bool> {
        if self.path.as_deref() != Some(target) {
            return Ok(false);
        }
        match fs::read(target) {
            Ok(bytes) => Ok(bytes != self.disk_content.as_bytes()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(true),
            Err(e) => Err(crate::err(e)),
        }
    }
    pub fn checkpoint(&self, draft: &Path) -> Result<()> {
        if self.dirty {
            write_json(draft, self)
        } else {
            match fs::remove_file(draft) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(crate::err(e)),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserves_bytes_and_detects_external_edits() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("中文 #% 文档.md");
        let original = "\u{feff}# 标题\r\n\r\n[位置](#section)\r\n";
        write(&file, original.as_bytes()).unwrap();
        let doc = Document::open(file.clone()).unwrap();
        assert_eq!(doc.content, original);
        write(&file, doc.content.as_bytes()).unwrap();
        assert!(!doc.conflict(&file).unwrap());
        write(&file, b"external").unwrap();
        assert!(doc.conflict(&file).unwrap());
        fs::remove_file(&file).unwrap();
        assert!(doc.conflict(&file).unwrap());
        assert_eq!(
            argument(
                &url::Url::from_file_path(&file).unwrap().to_string(),
                root.path()
            ),
            Some(file)
        );
    }

    #[test]
    fn validates_documents_and_lists_markdown_only() {
        let root = tempfile::tempdir().unwrap();
        for (name, bytes) in [
            ("binary.md", vec![0, 1]),
            ("invalid.txt", vec![255]),
            ("huge.markdown", vec![65; MAX_DOCUMENT + 1]),
        ] {
            let path = root.path().join(name);
            fs::write(&path, bytes).unwrap();
            assert!(read_document(&path).is_err());
        }
        fs::write(root.path().join(".hidden.md"), "").unwrap();
        assert_eq!(list(root.path()).unwrap().len(), 2);
        assert!(argument("--foo.md", root.path()).is_none());
        assert!(argument("a.MDOWN", root.path()).is_some());
    }

    #[test]
    fn drafts_are_independent() {
        let root = tempfile::tempdir().unwrap();
        let mut a = Document {
            dirty: true,
            content: "A".into(),
            ..Default::default()
        };
        let b = Document {
            dirty: true,
            content: "B".into(),
            ..Default::default()
        };
        let first = root.path().join("recovery.json");
        let second = root.path().join("recovery-2.json");
        a.checkpoint(&first).unwrap();
        b.checkpoint(&second).unwrap();
        a.dirty = false;
        a.checkpoint(&first).unwrap();
        assert!(!first.exists());
        assert_eq!(read_json(&second).unwrap()["content"], "B");
    }
}
