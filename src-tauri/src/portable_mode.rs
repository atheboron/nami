//! Windows portable-mode detection and self-contained storage path resolution.
//!
//! When a marker file named `portable` exists alongside the Windows executable,
//! Nami keeps all persistent data, caches, WebView2 user data, and metadata inside
//! `<exe_dir>/data/` instead of `%APPDATA%` / `%LOCALAPPDATA%`.

use std::path::{Path, PathBuf};

pub const PORTABLE_MARKER_FILE: &str = "portable";
pub const PORTABLE_DATA_DIR_NAME: &str = "data";

/// Strips Windows' `\\?\` (and `\\?\UNC\`) verbatim prefix from standard paths
/// (`< MAX_PATH` without trailing dots/spaces) because WebView2's
/// `CreateCoreWebView2EnvironmentWithOptions` rejects verbatim user-data paths.
pub fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.as_os_str().to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        let candidate = format!(r"\\{unc}");
        if candidate.len() < 260 && !candidate.ends_with(' ') && !candidate.ends_with('.') {
            return PathBuf::from(candidate);
        }
        return path.to_path_buf();
    }
    let Some(stripped) = raw.strip_prefix(r"\\?\") else {
        return path.to_path_buf();
    };
    let bytes = stripped.as_bytes();
    let is_drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    if is_drive && stripped.len() < 260 && !stripped.ends_with(' ') && !stripped.ends_with('.') {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

fn portable_data_dir_for_parent(exe_path: &Path) -> Option<PathBuf> {
    let normalized = strip_windows_verbatim_prefix(exe_path);
    let exe_dir = normalized.parent()?;
    if exe_dir.join(PORTABLE_MARKER_FILE).is_file() {
        Some(exe_dir.join(PORTABLE_DATA_DIR_NAME))
    } else {
        None
    }
}

/// Resolves `<exe_dir>/data` when `<exe_dir>/portable` exists as a regular file.
/// If `exe_path` itself is a symlink whose directory has no `portable` marker, falls back
/// to checking next to the canonicalized target executable.
pub fn resolve_portable_data_dir_from_exe(exe_path: &Path) -> Option<PathBuf> {
    if let Some(data_dir) = portable_data_dir_for_parent(exe_path) {
        return Some(data_dir);
    }
    let is_symlink = std::fs::symlink_metadata(exe_path)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false);
    if is_symlink {
        if let Ok(target) = std::fs::canonicalize(exe_path) {
            return portable_data_dir_for_parent(&target);
        }
    }
    None
}

pub fn cache_dir_from_data_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("cache")
}

pub fn webview_dir_from_data_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("webview2")
}

pub fn window_sizes_path_from_data_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("window-sizes.json")
}

pub fn app_paths_file_from_data_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("app-paths.json")
}

// Cross-platform: portable mode is a Windows distribution feature; macOS and `portable-ui`
// test builds always resolve standard platform directories.
#[cfg(all(target_os = "windows", not(feature = "portable-ui")))]
fn cached_portable_data_dir() -> Option<&'static Path> {
    use std::sync::OnceLock;
    static PORTABLE_DATA_DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
    PORTABLE_DATA_DIR
        .get_or_init(|| {
            std::env::current_exe()
                .ok()
                .and_then(|exe| resolve_portable_data_dir_from_exe(&exe))
        })
        .as_deref()
}

#[cfg(not(all(target_os = "windows", not(feature = "portable-ui"))))]
fn cached_portable_data_dir() -> Option<&'static Path> {
    None
}

/// Returns `<exe_dir>/data` when running in Windows portable mode, or `None` otherwise.
pub fn data_dir() -> Option<&'static Path> {
    cached_portable_data_dir()
}

/// Returns `true` when running in Windows portable mode.
pub fn is_portable() -> bool {
    data_dir().is_some()
}

/// Returns `<exe_dir>/data/cache` when running in Windows portable mode.
pub fn cache_dir() -> Option<PathBuf> {
    data_dir().map(cache_dir_from_data_dir)
}

/// Returns `<exe_dir>/data/webview2` when running in Windows portable mode.
pub fn webview_dir() -> Option<PathBuf> {
    data_dir().map(webview_dir_from_data_dir)
}

/// Returns `<exe_dir>/data/window-sizes.json` when running in Windows portable mode.
pub fn window_sizes_path() -> Option<PathBuf> {
    data_dir().map(window_sizes_path_from_data_dir)
}

/// Returns `<exe_dir>/data/app-paths.json` when running in Windows portable mode.
pub fn app_paths_file() -> Option<PathBuf> {
    data_dir().map(app_paths_file_from_data_dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_marker_file_enables_portable_data_layout() {
        let root = std::env::temp_dir().join(format!("nami-portable-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let exe = root.join("Nami.exe");
        std::fs::write(&exe, b"").unwrap();

        // Without marker file -> installed mode.
        assert_eq!(resolve_portable_data_dir_from_exe(&exe), None);

        // Directory named `portable` must not trigger portable mode.
        let marker_path = root.join(PORTABLE_MARKER_FILE);
        std::fs::create_dir(&marker_path).unwrap();
        assert_eq!(resolve_portable_data_dir_from_exe(&exe), None);
        std::fs::remove_dir(&marker_path).unwrap();

        // Regular file named `portable` activates portable mode.
        std::fs::write(&marker_path, b"portable mode marker\n").unwrap();
        let data = resolve_portable_data_dir_from_exe(&exe).expect("portable data dir");
        assert_eq!(data, root.join(PORTABLE_DATA_DIR_NAME));
        assert_eq!(cache_dir_from_data_dir(&data), data.join("cache"));
        assert_eq!(webview_dir_from_data_dir(&data), data.join("webview2"));
        assert_eq!(
            window_sizes_path_from_data_dir(&data),
            data.join("window-sizes.json")
        );
        assert_eq!(
            app_paths_file_from_data_dir(&data),
            data.join("app-paths.json")
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn verbatim_prefix_stripping_handles_drive_unc_and_long_paths() {
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\D:\Tools\Nami\Nami.exe")),
            PathBuf::from(r"D:\Tools\Nami\Nami.exe")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\UNC\server\share\Nami\Nami.exe")),
            PathBuf::from(r"\\server\share\Nami\Nami.exe")
        );
        let long_path = format!(r"\\?\D:\{}\Nami.exe", "a".repeat(260));
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(&long_path)),
            PathBuf::from(&long_path)
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"D:\Tools\Nami\Nami.exe")),
            PathBuf::from(r"D:\Tools\Nami\Nami.exe")
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlink_executable_falls_back_to_target_portable_marker() {
        let root = std::env::temp_dir().join(format!("nami-symlink-{}", uuid::Uuid::new_v4()));
        let real_dir = root.join("real");
        let link_dir = root.join("link");
        std::fs::create_dir_all(&real_dir).unwrap();
        std::fs::create_dir_all(&link_dir).unwrap();

        let real_exe = real_dir.join("Nami.exe");
        std::fs::write(&real_exe, b"").unwrap();
        std::fs::write(real_dir.join(PORTABLE_MARKER_FILE), b"portable\n").unwrap();

        let link_exe = link_dir.join("Nami.exe");
        std::os::unix::fs::symlink(&real_exe, &link_exe).unwrap();

        let resolved = resolve_portable_data_dir_from_exe(&link_exe).expect("resolved via symlink");
        let expected = std::fs::canonicalize(&real_dir)
            .unwrap()
            .join(PORTABLE_DATA_DIR_NAME);
        assert_eq!(resolved, expected);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn non_windows_or_portable_ui_never_reports_portable_runtime() {
        #[cfg(not(all(target_os = "windows", not(feature = "portable-ui"))))]
        {
            assert!(!is_portable());
            assert_eq!(data_dir(), None);
            assert_eq!(cache_dir(), None);
            assert_eq!(webview_dir(), None);
            assert_eq!(window_sizes_path(), None);
            assert_eq!(app_paths_file(), None);
        }
    }
}
