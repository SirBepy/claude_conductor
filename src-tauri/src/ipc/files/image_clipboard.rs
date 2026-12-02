//! The image menu's two desktop commands: put a picture on the system
//! clipboard, and say whether the file a picture came from is on this PC.

use tauri::AppHandle;

/// The frontend always sends PNG (it redraws anything else), which is the one
/// format `tauri`'s image decoder is built with here.
fn decode_png(base64: &str) -> Result<tauri::image::Image<'static>, String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64)
        .map_err(|e| format!("bad image data: {e}"))?;
    tauri::image::Image::from_bytes(&bytes).map_err(|e| format!("not a PNG image: {e}"))
}

/// Writes the bitmap itself, so it pastes into Paint, Slack and the composer.
#[tauri::command]
pub async fn copy_image_to_clipboard(app: AppHandle, base64: String) -> Result<(), String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    tauri::async_runtime::spawn_blocking(move || {
        let image = decode_png(&base64)?;
        app.clipboard().write_image(&image).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("copy_image_to_clipboard join error: {e}"))?
}

/// True only for an absolute path naming a file here: the menu offers "Show in
/// File Explorer" on nothing else. UNC and device paths are refused unread,
/// because merely stat-ing `\\host\share` makes Windows sign in to that host.
#[tauri::command]
pub async fn local_file_exists(path: String) -> bool {
    let mut head = path.chars();
    let is_sep = |c: Option<char>| matches!(c, Some('\\' | '/'));
    if is_sep(head.next()) && is_sep(head.next()) {
        return false;
    }
    let p = std::path::PathBuf::from(path);
    tauri::async_runtime::spawn_blocking(move || p.is_absolute() && p.is_file())
        .await
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;

    /// A 1x1 opaque red PNG.
    const RED_PIXEL: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

    #[test]
    fn a_png_decodes_to_its_own_pixels() {
        let image = decode_png(RED_PIXEL).unwrap();
        assert_eq!((image.width(), image.height()), (1, 1));
        assert_eq!(image.rgba(), [255, 0, 0, 255]);
    }

    #[test]
    fn bytes_that_are_not_a_png_are_refused() {
        let junk = base64::engine::general_purpose::STANDARD.encode(b"not an image");
        assert!(decode_png(&junk).err().unwrap().starts_with("not a PNG image"));
        assert!(decode_png("%%%").err().unwrap().starts_with("bad image data"));
    }

    #[tokio::test]
    async fn only_an_absolute_path_to_a_real_file_exists() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("shot.png");
        std::fs::write(&file, b"x").unwrap();
        assert!(local_file_exists(file.to_string_lossy().into_owned()).await);
        assert!(!local_file_exists(dir.path().to_string_lossy().into_owned()).await);
        assert!(!local_file_exists(dir.path().join("gone.png").to_string_lossy().into_owned()).await);
        assert!(!local_file_exists("Cargo.toml".into()).await);
    }

    #[tokio::test]
    async fn unc_and_device_paths_are_refused_even_for_a_real_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("shot.png");
        std::fs::write(&file, b"x").unwrap();
        // The verbatim form of a real file stands in for a share that exists.
        let verbatim = format!(r"\\?\{}", file.display());
        assert!(!local_file_exists(verbatim).await);
        assert!(!local_file_exists("//host/share/shot.png".into()).await);
    }
}
