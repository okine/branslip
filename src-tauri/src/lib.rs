use std::collections::HashMap;
use std::fs;
use std::io::{BufWriter, ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

const MAX_EXTERNAL_MD_BYTES: u64 = 5 * 1024 * 1024;
const MAX_EXTERNAL_IMG_BYTES: u64 = 20 * 1024 * 1024;

#[derive(serde::Serialize)]
struct PendingExternalFile {
    name: String,
    path: String,
    text: String,
    truncated: bool,
    bytes: u64,
}

static PENDING_OPEN_PATH: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn pending_open_path() -> &'static Mutex<Option<String>> {
    PENDING_OPEN_PATH.get_or_init(|| Mutex::new(None))
}

/* 桌面端通过系统「打开方式」或命令行参数启动时，捕获首个真实文件路径。 */
#[cfg(not(target_os = "android"))]
fn capture_cli_open_file() {
    for arg in std::env::args().skip(1) {
        if arg.is_empty() || arg.starts_with('-') {
            continue;
        }
        let p = PathBuf::from(&arg);
        if p.is_file() {
            let resolved = fs::canonicalize(&p).unwrap_or(p);
            if let Ok(mut guard) = pending_open_path().lock() {
                *guard = Some(resolved.to_string_lossy().into_owned());
            }
            break;
        }
    }
}

#[derive(serde::Serialize)]
struct DirEntry {
    name: String,
    kind: String,
}

/* 防止相对路径穿越（.. / 根路径 / Windows 盘符前缀）。
   允许正常的多级相对子路径（如 attachments/img.png）。 */
fn safe_join(dir: &str, rel: &str) -> Result<PathBuf, String> {
    let base = PathBuf::from(dir);
    let rel_p = Path::new(rel);
    if rel_p.is_absolute() {
        return Err(format!("非法路径（不允许绝对路径）: {}", rel));
    }
    let mut out = base;
    for comp in rel_p.components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("非法路径（包含越界段）: {}", rel));
            }
        }
    }
    Ok(out)
}

/* 判断两个路径是否指向同一个物理目录/文件（用于大小写不敏感文件系统上的仅改大小写重命名）。 */
fn is_same_existing_path(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    if let (Ok(ca), Ok(cb)) = (fs::canonicalize(a), fs::canonicalize(b)) {
        return ca == cb;
    }
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        if a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy()) {
            return true;
        }
    }
    false
}

#[tauri::command]
async fn list_dir(dir: String) -> Result<Vec<DirEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&dir);
        let mut out = Vec::new();
        let rd = fs::read_dir(&p).map_err(|e| e.to_string())?;
        for ent in rd {
            let ent = match ent { Ok(e) => e, Err(_) => continue };
            let ft = match ent.file_type() { Ok(t) => t, Err(_) => continue };
            /* 不跟随符号链接目录，防止扫描陷入循环 */
            if ft.is_symlink() { continue; }
            let name = ent.file_name().to_string_lossy().to_string();
            let kind = if ft.is_dir() { "dir" } else { "file" };
            out.push(DirEntry { name, kind: kind.into() });
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn read_text(dir: String, name: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = safe_join(&dir, &name)?;
        fs::read_to_string(&p).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn write_text(dir: String, name: String, text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dirp = PathBuf::from(&dir);
        if let Err(e) = fs::create_dir_all(&dirp) {
            return Err(format!("创建目录失败: {} (目录: {})", e, dir));
        }

        let final_p = safe_join(&dir, &name)?;
        let tmp_p = safe_join(&dir, &format!("{}.tmp", name))?;

        /* 先写 .tmp 并 sync_all 落盘，确保断电不会留下 0 字节文件 */
        {
            let mut f = fs::File::create(&tmp_p)
                .map_err(|e| format!("创建 .tmp 失败: {} (文件: {})", e, tmp_p.display()))?;
            if let Err(e) = f.write_all(text.as_bytes()).and_then(|_| f.sync_all()) {
                drop(f);
                let _ = fs::remove_file(&tmp_p);
                return Err(format!("写入 .tmp 失败: {} (文件: {})", e, tmp_p.display()));
            }
        }

        /* 直接原子替换：Unix rename(2) 与现代 Rust Windows MoveFileExW(REPLACE_EXISTING)
           均支持原位替换，绝不在 rename 前先删旧文件。 */
        match fs::rename(&tmp_p, &final_p) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::PermissionDenied && final_p.exists() => {
                /* 仅在目标文件被标为只读时去掉只读属性重试，仍不先删旧文件 */
                if let Ok(md) = fs::metadata(&final_p) {
                    let mut perms = md.permissions();
                    perms.set_readonly(false);
                    let _ = fs::set_permissions(&final_p, perms);
                }
                fs::rename(&tmp_p, &final_p).map_err(|e2| {
                    let _ = fs::remove_file(&tmp_p);
                    format!("重命名失败: {} (源: {}, 目标: {})", e2, tmp_p.display(), final_p.display())
                })
            }
            Err(e) => {
                let _ = fs::remove_file(&tmp_p);
                Err(format!("重命名失败: {} (源: {}, 目标: {})", e, tmp_p.display(), final_p.display()))
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn read_bytes_b64(dir: String, rel: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine;
        let p = safe_join(&dir, &rel)?;
        let bytes = fs::read(&p).map_err(|e| e.to_string())?;
        Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn write_bytes(dir: String, name: String, b64: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&b64).map_err(|e| e.to_string())?;

        /* 必须写绝对路径：Android 的系统「保存」对话框给的是 content:// URI，
           早先直接当路径用会变成相对路径、落到 / 上，报 "read only file system"。 */
        let dirp = PathBuf::from(&dir);
        if !dirp.is_absolute() {
            return Err(format!(
                "导出目录不是绝对路径（可能是 content:// URI）：{}", dir
            ));
        }
        fs::create_dir_all(&dirp)
            .map_err(|e| format!("创建目录失败：{}（{}）", dirp.display(), e))?;

        let out = safe_join(&dir, &name)?;
        fs::write(&out, bytes)
            .map_err(|e| format!("写入失败：{}（{}）", out.display(), e))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn mkdir(dir: String, name: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = safe_join(&dir, &name)?;
        fs::create_dir_all(p).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn exists(dir: String, name: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = safe_join(&dir, &name)?;
        if !p.exists() { return Ok(String::new()); }
        if p.is_dir() { Ok("dir".into()) } else { Ok("file".into()) }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn remove_entry(dir: String, name: String, recursive: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = safe_join(&dir, &name)?;
        let md = fs::symlink_metadata(&p).map_err(|e| e.to_string())?;
        if md.is_dir() {
            if recursive { fs::remove_dir_all(&p).map_err(|e| e.to_string()) }
            else { fs::remove_dir(&p).map_err(|e| e.to_string()) }
        } else {
            fs::remove_file(&p).map_err(|e| e.to_string())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn rename_path(from: String, to: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let f = PathBuf::from(&from);
        let t = PathBuf::from(&to);
        if !f.exists() {
            return Err(format!("源路径不存在: {}", f.display()));
        }
        if f == t {
            return Ok(());
        }
        /* 仅改大小写（Windows/macOS 大小写不敏感文件系统上 from 与 to 指向同一目录）：
           绝不能 remove_dir_all(&t)（那会把源目录自己删光），改为两步经临时名重命名。 */
        if is_same_existing_path(&f, &t) {
            let parent = f.parent().ok_or_else(|| "无法获取父目录".to_string())?;
            let nonce = ZIP_NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let tmp = parent.join(format!(".__szj_rename_tmp_{}_{}", std::process::id(), nonce));
            fs::rename(&f, &tmp).map_err(|e| e.to_string())?;
            if let Err(e) = fs::rename(&tmp, &t) {
                let _ = fs::rename(&tmp, &f);
                return Err(e.to_string());
            }
            return Ok(());
        }
        if t.exists() {
            let md = fs::symlink_metadata(&t).map_err(|e| e.to_string())?;
            if md.is_dir() { fs::remove_dir_all(&t).map_err(|e| e.to_string())?; }
            else { fs::remove_file(&t).map_err(|e| e.to_string())?; }
        }
        fs::rename(&f, &t).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    /* Web/Tauri 共享层用 '/' 拼路径；explorer.exe 对混合分隔符不稳，
       Windows 下统一成反斜杠再交给资源管理器。 */
    #[cfg(target_os = "windows")]
    let p = PathBuf::from(path.replace('/', "\\"));
    #[cfg(not(target_os = "windows"))]
    let p = PathBuf::from(&path);

    if !p.is_dir() {
        return Err("目录不存在或不是文件夹".into());
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer.exe")
            .arg(&p)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&p)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&p)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        Err("当前平台不支持打开文件夹".into())
    }
}

/* Android 上没有「选文件夹」这回事：tauri-plugin-dialog 在 Android 只用
   ACTION_GET_CONTENT / ACTION_CREATE_DOCUMENT，没有 ACTION_OPEN_DOCUMENT_TREE，
   所以 showOpenDialog({directory:true}) 永远不会返回目录。
   这里给一个固定位置：应用的外部私有目录
     /storage/emulated/0/Android/data/<identifier>/files/时枝笺
   不需要任何存储权限，文件管理器 / 数据线能看到，也方便整目录拷出来。
   兜底：应用私有目录（用户看不见，但一定能写）。 */
#[tauri::command]
fn default_storage_dir(app: tauri::AppHandle) -> Result<String, String> {
    use tauri::Manager;

    let identifier = app.config().identifier.clone();
    let mut candidates: Vec<PathBuf> = Vec::new();

    #[cfg(target_os = "android")]
    candidates.push(PathBuf::from(format!(
        "/storage/emulated/0/Android/data/{}/files/时枝笺", identifier
    )));

    #[cfg(not(target_os = "android"))]
    let _ = &identifier;

    if let Ok(d) = app.path().app_data_dir() {
        candidates.push(d.join("时枝笺"));
    }

    let mut last_err = String::from("没有可用目录");
    for c in candidates {
        match fs::create_dir_all(&c) {
            Ok(_) => return Ok(c.to_string_lossy().into_owned()),
            Err(e) => last_err = format!("{}（{}）", c.display(), e),
        }
    }
    Err(format!("无法创建存储目录：{}", last_err))
}

/* 这个目录能不能写：建目录 + 写一个探针文件再删掉。
   Android 11+ 上「所有文件访问」没授予时，对 /storage/emulated/0 下
   任意目录这里都会 EACCES —— 用它判断权限，不需要任何 Android API。 */
#[tauri::command]
async fn can_write_dir(dir: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&dir);
        if fs::create_dir_all(&p).is_err() { return false; }
        let probe = p.join(".shizhijian-write-probe");
        match fs::write(&probe, b"") {
            Ok(_) => { let _ = fs::remove_file(&probe); true }
            Err(_) => false,
        }
    })
    .await
    .unwrap_or(false)
}

/* 换存储目录时把旧目录整棵树复制过去（迁移用）。返回复制的文件数。 */
#[tauri::command]
async fn copy_dir_tree(from: String, to: String) -> Result<u32, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let src_root = PathBuf::from(&from);
        let dst_root = PathBuf::from(&to);
        let c_src = fs::canonicalize(&src_root)
            .map_err(|e| format!("源目录不可访问：{}", e))?;
        fs::create_dir_all(&dst_root)
            .map_err(|e| format!("创建目标目录失败：{}", e))?;
        let c_dst = fs::canonicalize(&dst_root)
            .map_err(|e| format!("目标目录不可访问：{}", e))?;
        if c_dst.starts_with(&c_src) {
            return Err("目标目录不能位于源目录内部".into());
        }

        fn rec(src: &Path, dst: &Path, n: &mut u32) -> std::io::Result<()> {
            fs::create_dir_all(dst)?;
            for ent in fs::read_dir(src)? {
                let ent = ent?;
                let ft = ent.file_type()?;
                /* 跳过符号链接，防止循环递归或读取外部文件 */
                if ft.is_symlink() { continue; }
                let p = ent.path();
                let q = dst.join(ent.file_name());
                if ft.is_dir() {
                    rec(&p, &q, n)?;
                } else if ft.is_file() {
                    fs::copy(&p, &q)?;
                    *n += 1;
                }
            }
            Ok(())
        }
        let mut n = 0u32;
        rec(&c_src, &c_dst, &mut n)
            .map_err(|e| format!("复制失败：{}", e))?;
        Ok(n)
    })
    .await
    .map_err(|e| e.to_string())?
}

/* ---------- 流式写盘（ZIP 导出用） ----------
 * write_bytes 每次都要把整份字节传过来；几 GB 的归档在 JS 侧就会 OOM。
 * 这里开一个长期持有的 BufWriter，按块追加，内存只占一块。
 */

static ZIP_WRITERS: OnceLock<Mutex<HashMap<u64, BufWriter<fs::File>>>> = OnceLock::new();
static ZIP_NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn zip_writers() -> &'static Mutex<HashMap<u64, BufWriter<fs::File>>> {
    ZIP_WRITERS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[tauri::command]
async fn zip_writer_open(path: String) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        if !p.is_absolute() {
            return Err(format!("导出路径不是绝对路径：{}", path));
        }
        if let Some(dir) = p.parent() {
            fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{}（{}）", dir.display(), e))?;
        }
        let f = fs::File::create(&p).map_err(|e| format!("创建文件失败：{}（{}）", p.display(), e))?;
        let id = ZIP_NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let mut map = zip_writers().lock().map_err(|e| e.to_string())?;
        map.insert(id, BufWriter::with_capacity(1 << 20, f));
        Ok(id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn zip_writer_append(id: u64, b64: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&b64).map_err(|e| e.to_string())?;
        let mut map = zip_writers().lock().map_err(|e| e.to_string())?;
        let w = map.get_mut(&id).ok_or_else(|| format!("写入句柄不存在：{}", id))?;
        w.write_all(&bytes).map_err(|e| format!("写入失败：{}", e))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn zip_writer_close(id: u64) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut map = zip_writers().lock().map_err(|e| e.to_string())?;
        let mut w = map.remove(&id).ok_or_else(|| format!("写入句柄不存在：{}", id))?;
        w.flush().map_err(|e| format!("flush 失败：{}", e))?;
        let f = w.into_inner().map_err(|e| format!("关闭失败：{}", e))?;
        let n = f.metadata().map(|m| m.len()).unwrap_or(0);
        Ok(n)
    })
    .await
    .map_err(|e| e.to_string())?
}

/* 桌面端：拉取并清空待预览的外部 Markdown 文件（最多读 5 MB，防止超大文件卡死 WebView）。 */
#[tauri::command]
async fn take_pending_open_file() -> Result<Option<PendingExternalFile>, String> {
    let path_opt = {
        let mut guard = pending_open_path().lock().map_err(|e| e.to_string())?;
        guard.take()
    };
    let Some(path_str) = path_opt else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path_str);
        let meta = fs::metadata(&p).map_err(|e| format!("无法读取文件信息：{}", e))?;
        let total_bytes = meta.len();
        let file = fs::File::open(&p).map_err(|e| format!("无法打开文件：{}", e))?;
        let mut buf = Vec::new();
        file.take(MAX_EXTERNAL_MD_BYTES + 1)
            .read_to_end(&mut buf)
            .map_err(|e| format!("读取文件失败：{}", e))?;
        let truncated = buf.len() as u64 > MAX_EXTERNAL_MD_BYTES;
        if truncated {
            buf.truncate(MAX_EXTERNAL_MD_BYTES as usize);
        }
        let text = String::from_utf8_lossy(&buf).into_owned();
        let name = p
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "未命名.md".into());
        Ok(Some(PendingExternalFile {
            name,
            path: path_str,
            text,
            truncated,
            bytes: total_bytes,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/* 桌面端：只读加载外部 Markdown 同目录（或子目录）下的相对路径图片，禁止越界目录穿越。 */
#[tauri::command]
async fn read_external_image_b64(base_file: String, rel: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine;
        let base_p = PathBuf::from(&base_file);
        let parent = base_p
            .parent()
            .ok_or_else(|| "无法解析文档所在目录".to_string())?;
        let parent_str = parent.to_string_lossy().into_owned();
        let target = safe_join(&parent_str, &rel)?;
        let ext = target
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg") {
            return Err("不支持的图片类型".into());
        }
        let meta = fs::metadata(&target).map_err(|e| e.to_string())?;
        if meta.len() > MAX_EXTERNAL_IMG_BYTES {
            return Err("图片过大".into());
        }
        let bytes = fs::read(&target).map_err(|e| e.to_string())?;
        Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

/* 兜底退出：窗口销毁被 ACL 拒绝时（少见，但真发生过），
   直接用 AppHandle 退出进程，保证"确认关闭"一定关得掉。 */
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(not(target_os = "android"))]
    capture_cli_open_file();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            list_dir, read_text, write_text, read_bytes_b64,
            write_bytes, mkdir, exists, remove_entry, rename_path,
            open_folder, default_storage_dir, can_write_dir, copy_dir_tree,
            zip_writer_open, zip_writer_append, zip_writer_close,
            take_pending_open_file, read_external_image_b64, quit_app
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
