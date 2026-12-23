use crate::{err, Result};
use serde_json::Value;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem as Native, Submenu},
    Emitter, Manager, WebviewWindow, Wry,
};

fn submenu(w: &WebviewWindow, spec: &Value) -> tauri::Result<Submenu<Wry>> {
    let app = spec["role"] == "appMenu";
    let parent = Submenu::new(w, spec["label"].as_str().unwrap_or("ITypora"), true)?;
    if app {
        parent.append(&MenuItem::with_id(
            w,
            "about",
            "关于 ITypora",
            true,
            None::<&str>,
        )?)?;
        parent.append(&Native::separator(w)?)?;
        parent.append(&Native::hide(w, None)?)?;
        parent.append(&Native::hide_others(w, None)?)?;
        parent.append(&Native::show_all(w, None)?)?;
        parent.append(&Native::separator(w)?)?;
        parent.append(&MenuItem::with_id(
            w,
            "quit",
            "退出 ITypora",
            true,
            Some("Cmd+Q"),
        )?)?;
        return Ok(parent);
    }
    for item in spec["submenu"].as_array().into_iter().flatten() {
        let label = item["label"].as_str().unwrap_or_default();
        if item["submenu"].is_array() {
            parent.append(&submenu(w, item)?)?;
            continue;
        }
        if item["type"] == "separator" {
            parent.append(&Native::separator(w)?)?;
            continue;
        }
        let role = item["role"].as_str().unwrap_or("");
        let native = match role {
            "cut" => Some(Native::cut(w, Some(label))?),
            "copy" => Some(Native::copy(w, Some(label))?),
            "paste" => Some(Native::paste(w, Some(label))?),
            "pasteAndMatchStyle" => Some(Native::paste_and_match_style(w, Some(label))?),
            "selectAll" => Some(Native::select_all(w, Some(label))?),
            _ => None,
        };
        if let Some(native) = native {
            parent.append(&native)?;
            continue;
        }
        let id = item["id"].as_str().unwrap_or(role);
        let enabled = item["enabled"].as_bool().unwrap_or(true);
        let key = item["accelerator"].as_str().map(|s| {
            s.replace(
                "CmdOrCtrl",
                if cfg!(target_os = "macos") {
                    "Cmd"
                } else {
                    "Ctrl"
                },
            )
            .replace("+=", "+Equal")
            .replace("+-", "+Minus")
            .replace("+,", "+Comma")
            .replace("+/", "+Slash")
            .replace("+[", "+BracketLeft")
            .replace("+]", "+BracketRight")
            .replace("+`", "+Backquote")
        });
        if let Some(checked) = item["checked"].as_bool() {
            parent.append(&CheckMenuItem::with_id(
                w,
                id,
                label,
                enabled,
                checked,
                key.as_deref(),
            )?)?;
        } else {
            parent.append(&MenuItem::with_id(w, id, label, enabled, key.as_deref())?)?;
        }
    }
    Ok(parent)
}
pub fn install(w: &WebviewWindow, spec: &Value) -> Result<Value> {
    let menu = Menu::new(w).map_err(err)?;
    for group in spec.as_array().ok_or("无效菜单")? {
        menu.append(&submenu(w, group).map_err(err)?).map_err(err)?;
    }
    #[cfg(not(target_os = "macos"))]
    w.set_menu(menu).map_err(err)?;
    #[cfg(target_os = "macos")]
    {
        let state = w.state::<crate::desktop::Desktop>();
        state.lock().editor(w)?.menu = Some(menu.clone());
        if state.lock().active == w.label() {
            w.app_handle().set_menu(menu).map_err(err)?;
        }
    }
    Ok(Value::Null)
}
pub fn dispatch(app: &tauri::AppHandle, event: tauri::menu::MenuEvent) {
    let id = event.id().as_ref();
    let state = app.state::<crate::desktop::Desktop>();
    let label = state.lock().active.clone();
    if id == "quit" {
        for window in app
            .webview_windows()
            .values()
            .filter(|w| w.label().starts_with("editor-"))
        {
            let _ = window.close();
        }
    } else {
        let _ = app.emit_to(label.as_str(), "action", id);
    }
}
