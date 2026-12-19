fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "desktop_call",
            "export_trace",
            "export_txt",
            "export_fio",
            "export_fio_comparison",
        ]),
    ))
    .expect("build ReDesk Tauri assets");
}
