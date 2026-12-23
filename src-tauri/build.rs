use std::{env, fs, path::PathBuf};

fn main() {
    let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../resources");
    println!("cargo:rerun-if-changed=../resources/defaults.json");
    println!("cargo:rerun-if-changed=../resources/themes");
    let read = |name: &str| -> serde_json::Value {
        serde_json::from_slice(&fs::read(root.join(name)).unwrap()).unwrap()
    };
    let mut data = String::from("&[\n");
    let palettes = read("defaults.json");
    let manifest = read("themes/manifest.json");
    for theme in palettes
        .as_array()
        .unwrap()
        .iter()
        .chain(manifest["themes"].as_array().unwrap())
    {
        let id = theme["id"].as_str().unwrap();
        let name = theme["fileName"].as_str().unwrap();
        let bytes = match theme["css"].as_str() {
            Some(css) => format!("{css:?}.as_bytes()"),
            None => format!("include_bytes!({:?})", root.join("themes").join(name)),
        };
        data.push_str(&format!("({id:?}, {name:?}, {bytes}),\n"));
    }
    data.push(']');
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("bundled.rs"),
        data,
    )
    .unwrap();
    tauri_build::build()
}
