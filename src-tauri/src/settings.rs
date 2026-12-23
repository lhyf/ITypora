use crate::{err, files, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Component, Path, PathBuf},
};

const MB: usize = 1024 * 1024;
const BUNDLED: &[(&str, &str, &[u8])] = include!(concat!(env!("OUT_DIR"), "/bundled.rs"));

pub fn defaults() -> Value {
    json!({"mode":"ir","size":"0","width":"0","typewriter":false,"fontFamily":"","theme":"paper",
        "showStatus":true,"showCount":true,"readingSpeed":400,"spellcheck":false,
        "codeLineNumbers":false,"autoSpace":false,"tabSize":4})
}

fn merge(current: &mut Value, update: &Value) {
    let Some(fields) = update.as_object() else {
        return;
    };
    for (name, value) in fields {
        let text = value.as_str().unwrap_or_default();
        let number = value
            .as_f64()
            .or_else(|| text.parse::<f64>().ok())
            .filter(|v| v.is_finite());
        let next = match name.as_str() {
            "mode" if matches!(text, "ir" | "wysiwyg") => value.clone(),
            "size" if text == "0" || number.is_some_and(|n| (10.0..=36.0).contains(&n)) => {
                json!(number.unwrap().to_string())
            }
            "width" if text == "0" || number.is_some_and(|n| n >= 500.0) => {
                json!(number.unwrap().to_string())
            }
            "width" if text.ends_with('%') => {
                let Ok(percent) = text[..text.len() - 1].parse::<f64>() else {
                    continue;
                };
                if !(1.0..=100.0).contains(&percent) {
                    continue;
                }
                json!(format!("{percent}%"))
            }
            "readingSpeed" if value.as_f64().is_some_and(|n| (50.0..=2000.0).contains(&n)) => {
                json!(number.unwrap().round() as i64)
            }
            "tabSize" if matches!(value.as_u64(), Some(2 | 4 | 8)) => value.clone(),
            "theme" | "fontFamily" if value.is_string() && text.len() <= 800 => value.clone(),
            _ if current[name].is_boolean() && value.is_boolean() => value.clone(),
            _ => continue,
        };
        current[name] = next;
    }
}

pub struct Settings {
    root: PathBuf,
    pub folder: PathBuf,
    settings: Value,
    initialized: bool,
    pub themes: Vec<Value>,
    legacy_ids: std::collections::HashMap<String, String>,
}

fn theme_name(name: &str) -> bool {
    !name.starts_with('.')
        && !name.contains(['\\', '/', ':', '\0'])
        && name.to_lowercase().ends_with(".css")
}

impl Settings {
    pub fn load(root: PathBuf) -> Result<Self> {
        let folder = root.join("themes");
        fs::create_dir_all(&folder).map_err(err)?;
        let marker = folder.join(".defaults-initialized");
        let installed = root.join("bundled-themes-installed.json");
        let mut ids = files::read_json(&installed)
            .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok())
            .unwrap_or_default();
        let old_ids = ids.len();
        for &(id, file, css) in BUNDLED {
            if id.starts_with("builtin:") {
                if ids.iter().any(|v| v == id) {
                    continue;
                }
                ids.push(id.to_string());
            } else if marker.exists() {
                continue;
            }
            if !folder.join(file).exists() {
                files::write(&folder.join(file), css)?;
            }
        }
        if !marker.exists() {
            files::write(&marker, b"1")?
        }
        if ids.len() != old_ids {
            files::write_json(&installed, &ids)?
        }
        let stored = files::read_json(&root.join("preferences.json"));
        let mut settings = defaults();
        if let Some(ref data) = stored {
            merge(&mut settings, data);
            if data.get("theme").is_none() && data["lightTheme"].is_string() {
                settings["theme"] = data["lightTheme"].clone();
            }
        }
        let mut result = Self {
            root,
            folder,
            settings,
            initialized: stored.is_some(),
            themes: vec![],
            legacy_ids: Default::default(),
        };
        // 0.4.x assigned a UUID to CSS imported through its file picker. Only
        // read the old (potentially large) CSS cache once, then retain the IDs.
        let mapping = result.root.join("theme-ids.json");
        if let Some(data) = files::read_json(&mapping) {
            result.legacy_ids = serde_json::from_value(data).unwrap_or_default();
        } else if let Some(Value::Array(items)) = files::read_json(&result.root.join("themes.json"))
        {
            for item in items {
                if let (Some(file), Some(id)) = (item["fileName"].as_str(), item["id"].as_str()) {
                    if theme_name(file) && uuid::Uuid::parse_str(id).is_ok() {
                        result.legacy_ids.insert(file.into(), id.into());
                    }
                }
            }
            files::write_json(&mapping, &result.legacy_ids)?;
        }
        result.refresh()?;
        Ok(result)
    }

    pub fn refresh(&mut self) -> Result<()> {
        let mut themes = Vec::new();
        for entry in fs::read_dir(&self.folder).map_err(err)?.flatten() {
            let file = entry.file_name().to_string_lossy().into_owned();
            if !theme_name(&file)
                || file.to_lowercase().ends_with(".user.css")
                || !entry.file_type().is_ok_and(|t| t.is_file())
            {
                continue;
            }
            let id = BUNDLED
                .iter()
                .find(|(_, f, _)| *f == file)
                .map(|(id, _, _)| id.to_string())
                .or_else(|| self.legacy_ids.get(&file).cloned())
                .unwrap_or_else(|| format!("file:{file}"));
            themes.push(json!({"id":id, "name":&file[..file.len()-4],"fileName":file,"css":"","warnings":[]}));
            if themes.len() == 100 {
                break;
            }
        }
        themes.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
        self.themes = themes;
        Ok(())
    }
    pub fn snapshot(&self) -> Value {
        json!({"settings":self.settings, "themes":self.themes, "themeFolder":self.folder,
            "themeErrors":[], "initialized":self.initialized,"baseCss":""})
    }
    pub fn save(&mut self, update: &Value) -> Result<()> {
        let mut next = self.settings.clone();
        merge(&mut next, update);
        files::write_json(&self.root.join("preferences.json"), &next)?;
        self.settings = next;
        self.initialized = true;
        Ok(())
    }
    pub fn install(&mut self, name: &str, css: &str) -> Result<()> {
        if !theme_name(name) || name.to_lowercase().ends_with(".user.css") || css.len() > 20 * MB {
            return Err("主题名称或大小无效".into());
        }
        files::write(&self.folder.join(name), css.as_bytes())?;
        self.refresh()?;
        let theme = self
            .themes
            .iter()
            .find(|t| t["fileName"] == name)
            .ok_or("主题加载失败")?;
        self.save(&json!({"theme":theme["id"]}))
    }
    pub fn custom_css(&mut self, css: &str) -> Result<()> {
        if css.len() > MB {
            return Err("自定义 CSS 不能超过 1 MB".into());
        }
        files::write(&self.folder.join("base.user.css"), css.as_bytes())
    }
}

// The renderer receives a relative handle, never an arbitrary filesystem reader.
// Each import can read CSS and supported fonts/images only inside its own root.
pub struct ThemeReader {
    root: PathBuf,
    bytes: usize,
    seen: std::collections::HashSet<PathBuf>,
}
impl ThemeReader {
    pub fn new(folder: &Path) -> Result<Self> {
        Ok(Self {
            root: folder.canonicalize().map_err(err)?,
            bytes: 0,
            seen: Default::default(),
        })
    }
    pub fn read(&mut self, name: &str, asset: bool, optional: bool) -> Result<Value> {
        if name.contains([':', '\0'])
            || Path::new(name)
                .components()
                .any(|p| !matches!(p, Component::Normal(_) | Component::CurDir))
        {
            return Err("主题资源不能超出所选 CSS 所在的文件夹".into());
        }
        let raw = self.root.join(name);
        if optional && !raw.exists() {
            return Ok(Value::Null);
        }
        let path = raw.canonicalize().map_err(err)?;
        if !path.starts_with(&self.root) {
            return Err("主题资源不能超出所选 CSS 所在的文件夹".into());
        }
        let ext = files::extension(&path);
        let mime = match (asset, ext.as_str()) {
            (false, "css") => "text/css",
            (true, "woff" | "woff2" | "ttf" | "otf") => &format!("font/{ext}"),
            (true, "png" | "gif" | "webp") => &format!("image/{ext}"),
            (true, "jpg" | "jpeg") => "image/jpeg",
            (true, "svg") => "image/svg+xml",
            _ => return Err("不支持的主题资源".into()),
        };
        let data = files::read_limited(&path, 16 * MB).map_err(err)?;
        if self.seen.insert(path) {
            self.bytes += data.len();
        }
        if self.bytes > 20 * MB {
            return Err("主题资源超过大小限制（单文件 16 MB，总计 20 MB）".into());
        }
        if asset {
            return Ok(json!(format!(
                "data:{mime};base64,{}",
                STANDARD.encode(data)
            )));
        }
        let compiled = BUNDLED.iter().any(|(id, file, css)| {
            id.starts_with("builtin:") && *file == name && data.as_slice() == *css
        });
        Ok(json!({"text":String::from_utf8(data).map_err(err)?,"compiled":compiled}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_import_keeps_its_id_and_removed_themes_stay_removed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let folder = Settings::load(root.into()).unwrap().folder;
        let id = uuid::Uuid::new_v4().to_string();
        files::write_json(
            &root.join("preferences.json"),
            &json!({"theme":id,"mode":"wysiwyg"}),
        )
        .unwrap();
        files::write_json(
            &root.join("themes.json"),
            &json!([{"fileName":"用户.css","id":id}]),
        )
        .unwrap();
        fs::write(folder.join("用户.css"), "#write {color: blue}").unwrap();
        fs::remove_file(folder.join("github.css")).unwrap();
        for _ in 0..2 {
            let store = Settings::load(root.into()).unwrap();
            assert_eq!(store.settings["theme"], id);
            assert_eq!(store.settings["mode"], "wysiwyg");
            assert!(store
                .themes
                .iter()
                .any(|t| t["id"] == id && t["fileName"] == "用户.css"));
            assert!(!folder.join("github.css").exists());
            assert_eq!(
                fs::read_to_string(folder.join("用户.css")).unwrap(),
                "#write {color: blue}"
            );
        }
    }

    #[test]
    fn settings_and_custom_themes_survive_migration() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Settings::load(dir.path().into()).unwrap();
        assert_eq!(store.themes.len(), 11);
        store
            .save(&json!({"width":"85.5%","size":99,"unknown":true,"tabSize":2}))
            .unwrap();
        store
            .install("My.css", ".editor-surface { color:red; }")
            .unwrap();
        let store = Settings::load(dir.path().into()).unwrap();
        assert_eq!(store.settings["theme"], "file:My.css");
        assert_eq!(store.settings["width"], "85.5%");
        assert_eq!(store.settings["size"], "0");
        assert_eq!(store.settings["tabSize"], 2);
        let mut reader = ThemeReader::new(&store.folder).unwrap();
        assert!(reader.read("../preferences.json", false, false).is_err());
        assert!(reader.read("My.css", true, false).is_err());
        assert!(reader.read("My.css", false, false).is_ok());
    }
}
