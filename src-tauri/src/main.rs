// Capypara 桌面版主进程。
//
// 职责：
//   1. 探测系统 Node（不内置运行时）
//   2. 启动 Node sidecar（承载既有 preload services.js）
//   3. 建窗口并把 sidecar 端口/token 注入前端
//   4. 托盘常驻：关窗口只隐藏，网关继续服务
//   5. 退出时优雅停止 sidecar

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod i18n;
mod node_runtime;
mod sidecar;

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{
    webview::PageLoadEvent, LogicalSize, Manager, PhysicalPosition, Position, RunEvent, Size,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_updater::UpdaterExt;

use node_runtime::NodeRuntime;
use serde::{Deserialize, Serialize};
use sidecar::Sidecar;

const MAIN_WINDOW: &str = "main";
const GUIDE_WINDOW: &str = "guide";
/// 托盘图标 id
const TRAY_ID: &str = "capypara-tray";
/// 托盘图标：水豚 + 头顶橘子，橘子颜色区分网关状态
const TRAY_ICON_OFF: &[u8] = include_bytes!("../icons/tray.png");
const TRAY_ICON_ON: &[u8] = include_bytes!("../icons/tray-on.png");
const TRAY_ICON_ERROR: &[u8] = include_bytes!("../icons/tray-error.png");
/// 托盘弹窗（WebView 面板，不是原生 NSMenu）
const TRAY_POPUP: &str = "tray-popup";
/// 独立小浮窗：由大浮窗的「缩小」打开，和托盘弹窗互不影响
const MINI_POPUP: &str = "mini-popup";
/// 弹窗宽度（逻辑像素）
const POPUP_WIDTH: f64 = 400.0;
const POPUP_MIN_HEIGHT: f64 = 120.0;
const POPUP_MAX_HEIGHT: f64 = 560.0;
/// 小浮窗尺寸：一行放本次用量与订阅余量，宽度按页面量出的内容自适应。
/// 下限按贴边单列时最窄的内容定：那里只剩一块 38px 的圆环 + 24px 内边距，
/// hover 才出现的按钮是浮层，不占宽度。
const MINI_WIDTH: f64 = 320.0;
const MINI_MIN_WIDTH: f64 = 48.0;
const MINI_MAX_WIDTH: f64 = 360.0;
const MINI_HEIGHT: f64 = 60.0;
const MINI_MIN_HEIGHT: f64 = 48.0;
/// 贴边单列时内容更高（本次用量 / 输出速率 / 每个圆环各占一行），上限相应放宽
const MINI_MAX_HEIGHT: f64 = 240.0;
/// 小浮窗离屏幕左右工作区边缘多近时吸附贴边（逻辑像素）
const MINI_DOCK_THRESHOLD: f64 = 32.0;
/// 弹窗与托盘图标之间的间距
const POPUP_GAP: f64 = 8.0;
/// 托盘点击与「失焦收起」的最小间隔：macOS 点托盘时弹窗会先失焦，
/// 紧接着的 Click 若被当成「打开」就会关不掉，用这个窗口期把同一次点击识别为「收起」。
const POPUP_TOGGLE_GRACE_MS: u64 = 350;
/// 开机自启时注入的启动参数：与 tauri-plugin-autostart 注册的 args 保持一致。
const AUTOSTART_ARG: &str = "--autostart";

// ==================== 命名迁移遗留常量 ====================
// 这些字面量已经在用户磁盘上存在，**不能跟着改名**，否则老数据读不到 / 不迁移。
// 仅用于迁移与只读回退，新写入一律用 capypara 命名
// （JS 侧同类清单见 public/preload/services/legacy.js）。

/// 当前数据目录名（与 .claude / .dsh / .codex 等 agent 配置同层，便于备份与排查）
const DATA_DIR_NAME: &str = ".capypara";
/// 上一代 / 更早一代的数据目录名（按新到旧）：3.x 用 .agentdeck，2.x 用 .ccconfig
const LEGACY_DATA_DIR_NAMES: &[&str] = &[".agentdeck", ".ccconfig"];
/// 兼容旧测试与引用：最近上一代目录名
const LEGACY_DATA_DIR_NAME: &str = ".agentdeck";
/// 更早一代的「应用数据」目录名（只迁移其中的 runtime.json 与日志）
const LEGACY_APP_SUPPORT_DIR: &str = "Library/Application Support/CCSwitch";
/// 更早一代的日志目录名
const LEGACY_LOG_DIR: &str = "Library/Logs/CCSwitch";
/// 3.x / 2.x 的语言 / 单位文档前缀（本机档与旧共享档），仅在库迁移尚未跑完时作只读回退
const LEGACY_LOCALE_DOC_PREFIXES: &[&str] = &["agentdeck_locale", "ccconfig_locale"];
const LEGACY_STATS_UNIT_DOC_PREFIXES: &[&str] = &["agentdeck_stats_unit", "ccconfig_stats_unit"];
/// 1.x 的语言文档（只读回退）
const LEGACY_SWITCH_LOCALE_DOC: &str = "ccswitch_locale";
/// 当前产品名：开机自启项按它登记（macOS 的 LaunchAgent 文件名 / Windows 的 Run 值名）
const PRODUCT_NAME: &str = "Capypara";
/// 历史自启项名。3.x 用产品名 AgentDeck / crate 名 agentdeck；2.x 用 CCConfig / ccconfig。
/// 它们都可能指向旧安装路径，启动时校验后清掉，再按当前名字重新登记。
const LEGACY_AUTOSTART_NAMES: &[&str] = &["AgentDeck", "agentdeck", "CCConfig", "ccconfig"];

struct AppState {
    sidecar: Mutex<Option<Sidecar>>,
    node: Option<NodeRuntime>,
    sidecar_dir: PathBuf,
}

/// 托盘图标在屏幕上的物理坐标（TrayIconEvent 给的 rect 可能是逻辑单位，统一换算后存这里）
#[derive(Clone, Copy, Debug)]
struct TrayAnchor {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// 客户端偏好（设置 → 客户端）。放在 DB 之外，因为 macOS 的 Dock 图标状态
/// 必须在 sidecar 就绪前、创建主窗口前读出来。
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct ClientPrefs {
    hide_dock_icon: bool,
}

fn client_prefs_path() -> PathBuf {
    data_dir().join("client.json")
}

fn read_client_prefs() -> ClientPrefs {
    std::fs::read_to_string(client_prefs_path())
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn write_client_prefs(prefs: &ClientPrefs) -> Result<(), String> {
    let dir = data_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let body = serde_json::to_vec_pretty(prefs).map_err(|e| e.to_string())?;
    let tmp = dir.join("client.json.tmp");
    std::fs::write(&tmp, body).map_err(|e| format!("写入客户端设置失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("设置文件权限失败: {e}"))?;
    }
    std::fs::rename(&tmp, client_prefs_path()).map_err(|e| format!("写入客户端设置失败: {e}"))
}

/// 设置 → 关于 → 自动更新。进度存在 Rust 侧，前端在安装命令执行期间轮询。
#[derive(Default)]
struct UpdateState {
    progress: Mutex<UpdateProgress>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress {
    /// idle / downloading / installing / ready / error
    stage: String,
    downloaded: u64,
    total: Option<u64>,
}

impl Default for UpdateProgress {
    fn default() -> Self {
        Self {
            stage: "idle".to_string(),
            downloaded: 0,
            total: None,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateCheck {
    available: bool,
    current_version: String,
    version: Option<String>,
    notes: Option<String>,
    date: Option<String>,
}

fn set_update_progress(app: &tauri::AppHandle, stage: &str, downloaded: u64, total: Option<u64>) {
    if let Some(state) = app.try_state::<UpdateState>() {
        if let Ok(mut progress) = state.progress.lock() {
            progress.stage = stage.to_string();
            progress.downloaded = downloaded;
            progress.total = total;
        }
    }
}

/// 小浮窗贴边方向。贴边后页面切为单列，窗口吸附在对应的工作区边缘。
#[derive(Clone, Copy, PartialEq, Eq)]
enum MiniDock {
    Left,
    Right,
}

#[derive(Default)]
struct MiniPopupState {
    /// 页面量出来的小浮窗宽高（逻辑像素）
    width: Mutex<f64>,
    height: Mutex<f64>,
    /// 用户拖动过：之后的尺寸变化不再自动吸附回托盘
    moved: Mutex<bool>,
    /// 当前贴边方向；None 表示自由浮动
    dock: Mutex<Option<MiniDock>>,
    /// 最近一次窗口移动时间：拖动停止后才结算贴边，避免拖动过程中反复换布局
    last_move: Mutex<Option<Instant>>,
    /// 本次拖动开始时的窗口位置；原地单击不触发贴边切换
    drag_origin: Mutex<Option<(i32, i32)>>,
    /// 已有后台线程在等待拖动结束
    dock_watcher: Mutex<bool>,
}

#[derive(Default)]
struct TrayPopupState {
    /// 最近一次点击的托盘图标位置；弹窗每次展开都按它重新定位
    anchor: Mutex<Option<TrayAnchor>>,
    /// 页面量出来的内容高度（逻辑像素）；resize 命令写入，展开时按它设窗口尺寸
    height: Mutex<f64>,
    /// 上一次「因失焦而收起」的时间，用于区分「点托盘收起」与「点托盘打开」
    hidden_by_blur: Mutex<Option<Instant>>,
}

/// 背景外观（外观切换 / 托盘点击时都要用）
fn theme_of(dark: bool) -> tauri::Theme {
    if dark {
        tauri::Theme::Dark
    } else {
        tauri::Theme::Light
    }
}

/// 目标数据目录只剩残壳、又挪不开时记录回退目录：表示「本次启动不能用新目录」。
///
/// 设置后 `data_dir()` 回退到该旧目录，进程内所有读写（sidecar、日志、runtime.json 缓存）
/// 都落在同一处，不会出现 Rust 读旧目录、JS 落到新空壳的割裂。下次启动会重试迁移。
static DATA_DIR_FALLBACK: Mutex<Option<PathBuf>> = Mutex::new(None);

/// 用户主目录。Windows 默认没有 HOME，只有 USERPROFILE / HOMEDRIVE+HOMEPATH。
pub(crate) fn home_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(p) = std::env::var_os("USERPROFILE").filter(|s| !s.is_empty()) {
            return PathBuf::from(p);
        }
        if let (Some(drive), Some(path)) = (
            std::env::var_os("HOMEDRIVE").filter(|s| !s.is_empty()),
            std::env::var_os("HOMEPATH").filter(|s| !s.is_empty()),
        ) {
            let mut home = PathBuf::from(drive);
            home.push(path);
            return home;
        }
    }
    std::env::var_os("HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            if cfg!(target_os = "windows") {
                PathBuf::from("C:\\")
            } else {
                PathBuf::from("/tmp")
            }
        })
}

/// 数据目录：~/.capypara（与 .claude / .dsh / .codex 等 agent 配置同层，便于备份与排查）。
/// 环境变量给测试与特殊部署用；CAPYPARA_DATA_DIR 优先，回退 2.x / 1.x 的旧变量名。
///
/// 本函数只做解析、无副作用，所以启动顺序不敏感：`migrate_data_dir()` 判定目标只剩残壳
/// 又挪不开时会置位 `DATA_DIR_FALLBACK`，此后的调用（interior 的 log/sidecar/缓存）
/// 一律落在旧目录，不会一半进程读新空壳、一半读旧数据。
pub(crate) fn data_dir() -> PathBuf {
    if let Some(dir) = data_dir_env() {
        return dir;
    }
    if let Ok(guard) = DATA_DIR_FALLBACK.lock() {
        if let Some(legacy) = guard.clone() {
            if legacy.is_dir() {
                return legacy;
            }
        }
    }
    home_dir().join(DATA_DIR_NAME)
}

/// 显式指定的数据目录（测试与特殊部署）。返回 `Some` 时调用方不应再做目录搬迁。
fn data_dir_env() -> Option<PathBuf> {
    for name in [
        "CAPYPARA_DATA_DIR",
        "AGENTDECK_DATA_DIR",
        "CCCONFIG_DATA_DIR",
        "CCSWITCH_DATA_DIR",
    ] {
        if let Some(dir) = std::env::var_os(name).filter(|s| !s.is_empty()) {
            return Some(PathBuf::from(dir));
        }
    }
    None
}

/// 去掉 Windows 的 verbatim 前缀（`\\?\C:\...` → `C:\...`）。
///
/// tauri 的 `resource_dir()` 内部对 exe 路径做了 `canonicalize()`，Windows 上拿到的是
/// `\\?\C:\Users\...\sidecar`。Rust 自己用没事，但**交给 Node 会炸**：Node 24.x 的
/// `fs.realpathSync` 把根 `\\?\C:\` 原样传给 libuv，libuv 去掉末尾分隔符后只剩 `C:`，
/// 直接抛 `EISDIR: illegal operation on a directory, lstat 'C:'`，sidecar 起不来
/// （v1.3.0 Windows 版「打不开」的根因，Node 24.18.1 上复现；新版本 Node 才修）。
/// 凡是传给 Node 的路径都要先过这里。
#[cfg(target_os = "windows")]
pub(crate) fn simplify_path(path: PathBuf) -> PathBuf {
    let simplified = {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            // UNC 的 verbatim 形式：\\?\UNC\server\share → \\server\share
            Some(format!(r"\\{rest}"))
        } else {
            s.strip_prefix(r"\\?\").map(str::to_string)
        }
    };
    match simplified {
        Some(s) => PathBuf::from(s),
        None => path,
    }
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn simplify_path(path: PathBuf) -> PathBuf {
    path
}

fn log_dir() -> PathBuf {
    data_dir().join("logs")
}

/// 递归复制目录，返回是否全部成功。逐个文件校验大小，任何一步失败都返回 false
/// （调用方据此保留旧目录，宁可不删也不能丢数据）。
fn copy_dir_verified(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let ty = entry.file_type()?;
        if ty.is_dir() {
            copy_dir_verified(&from, &to)?;
        } else if ty.is_symlink() {
            // 符号链接按链接本身复制，跟随目标可能复制出无限递归 / 越界文件
            let target = std::fs::read_link(&from)?;
            #[cfg(unix)]
            {
                let _ = std::fs::remove_file(&to);
                std::os::unix::fs::symlink(target, &to)?;
            }
            #[cfg(not(unix))]
            {
                std::fs::copy(&from, &to)?;
                let _ = target;
            }
        } else {
            std::fs::copy(&from, &to)?;
            let a = std::fs::metadata(&from)?.len();
            let b = std::fs::metadata(&to)?.len();
            if a != b {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    format!("复制后大小不一致: {} ({} != {})", from.display(), a, b),
                ));
            }
            if std::fs::read(&from)? != std::fs::read(&to)? {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    format!("复制后校验不一致: {}", from.display()),
                ));
            }
        }
    }
    Ok(())
}

/// 上一代数据目录（`~/.ccconfig`）→ 当前数据目录（`~/.capypara`）的结果。
///
/// 与 `public/preload/services/local-db.js` 的 `migrateLegacyDataDir()` 返回值语义一一对应：
/// `PartialBlocked` / `CopyFailed` 都表示「本次不能用新目录」。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DataDirMigrate {    /// 没有上一代目录，无需搬
    NoLegacy,
    /// 目标已有真正的数据：跳过，不覆盖、不合并
    AlreadyHasData,
    /// 搬迁成功
    Migrated,
    /// 目标只有残壳且挪不开：本次回退旧目录，下次启动重试
    PartialBlocked,
    /// 跨卷复制校验失败或删旧目录失败：本次回退旧目录，下次启动重试
    CopyFailed,
}

impl DataDirMigrate {
    /// 本次是否必须继续使用旧目录（不能落到新目录上）。
    fn keeps_legacy(self) -> bool {
        matches!(self, Self::PartialBlocked | Self::CopyFailed)
    }
}

/// 目标数据目录里是否已经有真正的数据（不是只留一个空壳或一把密钥）。
///
/// 判据与 `public/preload/services/local-db.js` 的 `dataDirHasData()` 保持一致。
fn data_dir_has_data(dir: &std::path::Path) -> bool {
    dir.join("db").is_dir()
        || dir.join("runtime.json").is_file()
        || dir.join("client.json").is_file()
}

/// 把目标目录里那个「只有 crypto.key 之类的残壳」挪开，换个带时间戳的名字。
///
/// 不删除：残壳里可能还有用户手动塞进去的文件，留着让人能翻。同名已存在时加序号，
/// 保证连续两次失败重试不会互相覆盖。
fn move_shell_aside(target: &std::path::Path) -> std::io::Result<PathBuf> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "capypara".to_string());
    for n in 0..100 {
        let suffix = if n == 0 {
            format!(".pre-migrate-{stamp}")
        } else {
            format!(".pre-migrate-{stamp}-{n}")
        };
        let aside = target.with_file_name(format!("{name}{suffix}"));
        if aside.exists() {
            continue;
        }
        std::fs::rename(target, &aside)?;
        return Ok(aside);
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "找不到可用的 .pre-migrate-* 名字",
    ))
}

/// 数据目录搬迁的纯逻辑（可测：不读环境变量、不写日志、不碰全局标记）。
///
/// - 目标已有数据（`db/`、`runtime.json` 或 `client.json`）：跳过，不覆盖、不合并。
/// - 目标存在但只是残壳（早期启动只写了一把 crypto.key 之类）：整体挪到
///   `<target>.pre-migrate-<unix 秒>` 后再正常迁移，避免用户升级后看到空库。
/// - 同卷：`fs::rename` 一次搬完（原子、最快）。
/// - 跨卷 / 权限等原因 rename 失败：递归复制并逐文件校验大小，全部成功后才删旧目录；
///   任何一步失败都保留旧目录，调用方据此回退旧目录。
fn migrate_data_dir_in(
    legacy: &std::path::Path,
    target: &std::path::Path,
    log: &mut dyn FnMut(&str),
) -> DataDirMigrate {
    if !legacy.is_dir() {
        return DataDirMigrate::NoLegacy;
    }
    if target.exists() {
        if data_dir_has_data(target) {
            log(&format!(
                "数据目录已有数据，跳过上一代目录迁移：{}",
                target.display()
            ));
            return DataDirMigrate::AlreadyHasData;
        }
        match move_shell_aside(target) {
            Ok(aside) => log(&format!(
                "目标数据目录只有空壳，已挪到 {} 后再迁移",
                aside.display()
            )),
            Err(e) => {
                log(&format!(
                    "目标数据目录 {} 不完整，但挪开失败（{e}）；本次不迁移，继续使用旧目录 {}",
                    target.display(),
                    legacy.display()
                ));
                return DataDirMigrate::PartialBlocked;
            }
        }
    }

    match std::fs::rename(legacy, target) {
        Ok(()) => {
            log(&format!(
                "已迁移数据目录 {} → {}（rename）",
                legacy.display(),
                target.display()
            ));
            return DataDirMigrate::Migrated;
        }
        Err(e) => {
            log(&format!(
                "rename 数据目录失败（{e}），改为复制：{} → {}",
                legacy.display(),
                target.display()
            ));
        }
    }

    let temp = target.with_file_name(format!(
        ".capypara.migrating-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&temp);
    match copy_dir_verified(legacy, &temp).and_then(|()| std::fs::rename(&temp, target)) {
        Ok(()) => match std::fs::remove_dir_all(legacy) {
            Ok(()) => {
                log(&format!(
                    "已迁移并校验数据目录 {} → {}（复制后删除旧目录）",
                    legacy.display(),
                    target.display()
                ));
                DataDirMigrate::Migrated
            }
            Err(e) => {
                log(&format!(
                    "已复制校验到 {}，但删除旧目录 {} 失败：{e}；旧目录保留，可手动清理",
                    target.display(),
                    legacy.display()
                ));
                // 新目录已完整可用：继续用新目录，旧目录只是冗余副本
                DataDirMigrate::Migrated
            }
        },
        Err(e) => {
            log(&format!(
                "复制数据目录失败：{e}；旧目录 {} 保留，本次继续使用旧目录",
                legacy.display()
            ));
            let _ = std::fs::remove_dir_all(&temp);
            // 半截副本里可能已经有 db/，留着会让下次启动误判「目标已有数据」而跳过迁移。
            if !data_dir_has_data(target) {
                let _ = std::fs::remove_dir_all(target);
            }
            DataDirMigrate::CopyFailed
        }
    }
}

/// 启动期的数据目录搬迁：读环境变量与全局标记，把结果写进 `DATA_DIR_FALLBACK`。
///
/// 时序上必须先于 `migrate_legacy_data()`：后者要从新目录里判断是否已有数据。
/// 也必须在任何 `data_dir()` 消费者之前跑（`main()` 的 `setup()` 第一件事），
/// 否则 sidecar / 日志可能先在新空壳上建目录。
fn migrate_data_dir() {
    if data_dir_env().is_some() {
        return;
    }
    let home = home_dir();
    let target = home.join(DATA_DIR_NAME);
    let sources: Vec<PathBuf> = LEGACY_DATA_DIR_NAMES
        .iter()
        .map(|name| home.join(name))
        .filter(|dir| dir.is_dir())
        .collect();
    if sources.is_empty() {
        return;
    }
    let legacy = sources[0].clone();
    let _lock = acquire_migration_lock(&home);
    if _lock.is_none() && !data_dir_has_data(&target) {
        // 另一进程正在迁移：本次不迁移，继续使用旧目录
        if let Ok(mut guard) = DATA_DIR_FALLBACK.lock() {
            *guard = Some(legacy);
        }
        return;
    }
    let mut lines: Vec<String> = Vec::new();
    let outcome = migrate_data_dir_in(&legacy, &target, &mut |line| lines.push(line.to_string()));
    // 全局标记与日志分开写：log_event 自己也走 data_dir()，不能在搬迁结果落定前调用
    if let Ok(mut guard) = DATA_DIR_FALLBACK.lock() {
        *guard = if outcome.keeps_legacy() { Some(legacy) } else { None };
    }
    for line in lines {
        log_event(&line);
    }
}

struct MigrationLock(PathBuf);
impl Drop for MigrationLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// 与 JS 侧 local-db 共用同一个迁移锁文件，避免桌面版与 uTools 同时搬目录。
fn acquire_migration_lock(home: &std::path::Path) -> Option<MigrationLock> {
    let file = home.join(".capypara.migrate.lock");
    let started = std::time::Instant::now();
    loop {
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&file) {
            Ok(_) => return Some(MigrationLock(file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if let Ok(meta) = std::fs::metadata(&file) {
                    if let Ok(modified) = meta.modified() {
                        if modified.elapsed().map(|d| d.as_secs() > 30).unwrap_or(false) {
                            let _ = std::fs::remove_file(&file);
                            continue;
                        }
                    }
                }
                if started.elapsed() > std::time::Duration::from_millis(2500) {
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(e) => {
                log_event(&format!("创建迁移锁失败：{e}"));
                return None;
            }
        }
    }
}

/// 把改名/改位置之前的数据一次性搬到新目录（新位置已有数据时跳过，不覆盖）。
///
/// DB 已改为 `~/.capypara/db/` 下每文档一个 JSON 文件，旧的 `db.json` 不再读取也不再搬运；
/// 这里只迁移更早一代（CCSwitch）的 Node 路径缓存与日志。
fn migrate_legacy_data() {
    let home = home_dir();
    let new_dir = data_dir();
    let legacy_dir = home.join(LEGACY_APP_SUPPORT_DIR);

    // 新位置已有数据（新格式的 db/ 目录或 runtime.json）就跳过
    if new_dir.join("db").is_dir() || new_dir.join("runtime.json").is_file() {
        return;
    }

    let runtime_src = legacy_dir.join("runtime.json");
    if runtime_src.is_file() {
        if let Err(e) = std::fs::create_dir_all(&new_dir) {
            log_event(&format!("创建数据目录失败: {e}"));
            return;
        }
        match std::fs::copy(&runtime_src, new_dir.join("runtime.json")) {
            Ok(_) => log_event(&format!("已迁移 runtime.json → {}", new_dir.display())),
            Err(e) => log_event(&format!("迁移 runtime.json 失败: {e}")),
        }
    }
    // 旧日志一并搬过来，保留排查线索
    let old_log = home.join(LEGACY_LOG_DIR).join("sidecar.log");
    if old_log.is_file() {
        let _ = std::fs::create_dir_all(log_dir());
        let _ = std::fs::copy(&old_log, log_dir().join("sidecar.log"));
    }
}

/// 生产：<App>/Contents/Resources/sidecar；开发：src-tauri/resources/sidecar
///
/// Windows 的 `resource_dir()` 是 canonicalize 过的 verbatim 路径，这里必须转回普通路径，
/// 否则 Node 起不来（见 `simplify_path` 注释）。
///
/// 开发回退路径只在 debug 构建里内联：`env!("CARGO_MANIFEST_DIR")` 会把构建机的绝对路径
/// 写进 release 二进制，既泄漏本地目录，也会让 residue 检查命中无关的路径片段。
fn resolve_sidecar_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(dir) = app.path().resource_dir() {
        let candidate = simplify_path(dir.join("sidecar"));
        if candidate.join("server.js").is_file() {
            return candidate;
        }
    }
    #[cfg(debug_assertions)]
    {
        return simplify_path(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/sidecar"));
    }
    #[cfg(not(debug_assertions))]
    {
        // release 里资源目录缺失说明安装包不完整，交给调用方按「找不到 sidecar」处理
        app.path()
            .resource_dir()
            .map(|dir| simplify_path(dir.join("sidecar")))
            .unwrap_or_else(|_| PathBuf::from("sidecar"))
    }
}

/// 读系统外观（AppHandle 无 theme() 取值接口，窗口创建前只能问系统）。
/// macOS 走 defaults；Windows 读注册表 AppsUseLightTheme（0 = 深色）。
#[cfg(target_os = "macos")]
fn system_is_dark() -> bool {
    std::process::Command::new("defaults")
        .args(["read", "-g", "AppleInterfaceStyle"])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().eq_ignore_ascii_case("Dark"))
        .unwrap_or(false)
}

#[cfg(target_os = "windows")]
fn system_is_dark() -> bool {
    let mut cmd = std::process::Command::new("reg");
    cmd.args([
        "query",
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        "/v",
        "AppsUseLightTheme",
    ]);
    node_runtime::hide_console(&mut cmd);
    cmd.output()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_lowercase().contains("0x0"))
        .unwrap_or(false)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn system_is_dark() -> bool {
    false
}

/// 注入 sidecar 端口/token（bridge 每次调用时动态读取这两个全局，重启 sidecar 后用 eval 刷新）
fn port_script(port: u16, token: &str) -> String {
    format!(
        "window.__CAPYPARA_PORT__ = {}; window.__CAPYPARA_TOKEN__ = {};",
        port,
        serde_json::to_string(token).unwrap_or_else(|_| "\"\"".into())
    )
}

/// WebView 没有可靠的跨平台 Tauri window show 事件；所有「打开主窗口」最终都走 show_main。
/// 每次真正显示后通知前端检查更新；页面尚未完成后端会重复派发，由前端合并并发检查。
const MAIN_SHOWN_SCRIPT: &str =
    "window.dispatchEvent(new Event('capypara-main-shown'));";

fn notify_main_shown(win: &WebviewWindow) {
    let _ = win.eval(MAIN_SHOWN_SCRIPT);
}

fn show_main_window(win: &WebviewWindow) {
    let _ = win.show();
    let _ = win.unminimize();
    let _ = win.set_focus();
    notify_main_shown(win);
}

/// `show` = false 用于开机自启：窗口照常建好（托盘「打开主窗口」随后可直接 show），
/// 但不抢焦点、不弹到用户面前。
fn build_main_window(
    app: &tauri::AppHandle,
    port: u16,
    token: &str,
    show: bool,
) -> tauri::Result<()> {
    let script = port_script(port, token);
    // 首帧外观跟随系统：显式设 theme，否则 WKWebView 停在 Aqua 外观（prefers-color-scheme 永远 light）。
    let dark = system_is_dark();
    let builder = WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::App("index.html".into()))
        .title("Capypara")
        // 默认尺寸 = 左侧 agent 切换栏刚好出现的宽度：前端 src/Switch/index.vue 的
        // updateAgentRail 要求 (innerWidth - 800) / 2 >= 100，即 1000（800 内容 + 两侧各 100）；
        // 再宽就只是两侧留白变大，故 1000 是能“看见侧栏”的最小窗口。高度取宽度的 80%。
        .inner_size(1000.0, 800.0)
        .min_inner_size(900.0, 600.0)
        .center()
        // 透明窗口：页面底色交给原生毛玻璃（vibrancy）与应用自己的深色底，
        // 不再用不透明 background_color —— 否则玻璃与 WebGL 背景特效都会被盖住。
        .transparent(true);

    // overlay 透明标题栏是 macOS 专属：Windows 保留系统标题栏（红绿灯/拖区/圆角交给 DWM），
    // 这两个 builder 方法在 tauri 里只在 macOS 上存在，写死会直接编不过 Windows。
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);

    // 不在显式设置 theme 前显示，避开 WebView 默认外观下的一帧白底。
    let builder = builder
        .visible(false)
        .theme(Some(theme_of(dark)))
        .on_page_load(|win, payload| {
            if payload.event() == PageLoadEvent::Finished && win.is_visible().unwrap_or(false) {
                notify_main_shown(&win);
            }
        })
        .initialization_script(&script);

    let win = builder.build()?;
    apply_main_background(&win, dark);
    if show {
        show_main_window(&win);
    }
    Ok(())
}

/// 主窗口背景：macOS 用 NSVisualEffectView；Windows 用 Mica/亚克力（失败退模糊）。
/// 页面根节点保持透明，背景材质全部由原生视图提供（见 desktop/bridge/window-shim.js 的说明）。
fn apply_main_background(win: &tauri::WebviewWindow, dark: bool) {
    #[cfg(target_os = "macos")]
    {
        let _ = dark;
        apply_glass(
            win,
            None,
            "主窗口",
            window_vibrancy::NSVisualEffectMaterial::UnderWindowBackground,
        );
    }
    #[cfg(target_os = "windows")]
    {
        apply_windows_background(win, dark, "主窗口");
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (win, dark);
    }
}

/// 原生毛玻璃（NSVisualEffectView）：UnderWindowBackground = 系统窗口材质（跟随深浅色），
/// 即 uTools 8 亚克力观感的同源效果。state=Active 让窗口失焦时玻璃不灰化。
/// radius 传给玻璃视图做圆角（无边框弹窗需要）；失败不致命，仅告警。
#[cfg(target_os = "macos")]
fn apply_glass(
    win: &tauri::WebviewWindow,
    radius: Option<f64>,
    label: &str,
    material: window_vibrancy::NSVisualEffectMaterial,
) {
    use window_vibrancy::{apply_vibrancy, NSVisualEffectState};
    match apply_vibrancy(win, material, Some(NSVisualEffectState::Active), radius) {
        Ok(_) => eprintln!("[capypara] 已应用原生毛玻璃背景（{label}）"),
        Err(e) => eprintln!("[capypara] 应用毛玻璃失败（{label}，退化为透明窗口）: {e}"),
    }
}

/// Windows 主窗口背景：Win11 优先 Mica（系统窗口材质、性能好），
/// 失败（Win10/更早）退亚克力，再失败退旧版模糊。
#[cfg(target_os = "windows")]
fn apply_windows_background(win: &WebviewWindow, dark: bool, label: &str) {
    match window_vibrancy::apply_mica(win, Some(dark)) {
        Ok(_) => {
            eprintln!("[capypara] 已应用 Mica 背景（{label}）");
            return;
        }
        Err(e) => eprintln!("[capypara] Mica 不可用（{label}）: {e}"),
    }
    apply_windows_acrylic(win, dark, label);
}

/// Windows 亚克力（Win10 1809+）；失败再退旧版模糊（Win7）。
#[cfg(target_os = "windows")]
fn apply_windows_acrylic(win: &WebviewWindow, dark: bool, label: &str) {
    let tint = if dark {
        (24u8, 24u8, 28u8, 150u8)
    } else {
        (250u8, 250u8, 252u8, 130u8)
    };
    match window_vibrancy::apply_acrylic(win, Some(tint)) {
        Ok(_) => eprintln!("[capypara] 已应用亚克力背景（{label}）"),
        Err(e) => {
            eprintln!("[capypara] 亚克力失败（{label}），退化为模糊: {e}");
            let _ = window_vibrancy::apply_blur(win, Some(tint));
        }
    }
}

/// 托盘弹窗的背景：macOS 用 NSVisualEffectView（Popover 材质，和系统弹出面板同源），
/// Windows 用亚克力（弹窗不适合 Mica；失败退化为旧版模糊）。页面自己只负责内容与淡色叠层。
fn apply_popup_background(win: &WebviewWindow, dark: bool) {
    #[cfg(target_os = "macos")]
    {
        apply_glass(
            win,
            Some(14.0),
            "托盘弹窗",
            window_vibrancy::NSVisualEffectMaterial::Popover,
        );
        let _ = dark;
    }
    #[cfg(target_os = "windows")]
    {
        apply_windows_acrylic(win, dark, "托盘弹窗");
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (win, dark);
    }
}

/// 找包含指定物理坐标的显示器。
/// 不用 `monitor_from_point`：macOS 上 tao 把 CGDisplayBounds（点）直接当输入，
/// 而托盘事件给的是「点 × scale」的物理坐标，Retina 屏右边/底部的图标会查不到显示器。
fn monitor_at(app: &tauri::AppHandle, x: f64, y: f64) -> Option<tauri::Monitor> {
    let monitors = app.available_monitors().ok()?;
    let mut fallback = None;
    for monitor in monitors {
        let pos = monitor.position();
        let size = monitor.size();
        let left = pos.x as f64;
        let top = pos.y as f64;
        if x >= left
            && x < left + size.width as f64
            && y >= top
            && y < top + size.height as f64
        {
            return Some(monitor);
        }
        fallback.get_or_insert(monitor);
    }
    fallback
}

/// 托盘点击时 rect 可能给的是逻辑单位：按点击位置所在显示器换算成物理像素
fn anchor_from_rect(app: &tauri::AppHandle, position: PhysicalPosition<f64>, rect: tauri::Rect) -> TrayAnchor {
    let scale = monitor_at(app, position.x, position.y)
        .map(|m| m.scale_factor())
        .unwrap_or(1.0);
    let pos = rect.position.to_physical::<f64>(scale);
    let size = rect.size.to_physical::<f64>(scale);
    TrayAnchor {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    }
}

/// 弹窗创建（常驻隐藏）：首次展开零等待，页面在后台先把数据与尺寸量好。
/// 注入 sidecar 端口/token + 当前语言的 native.json「tray」文案；语言切换后每次展开会重新注入。
fn build_tray_popup(app: &tauri::AppHandle, port: u16, token: &str) -> tauri::Result<WebviewWindow> {
    let dark = system_is_dark();
    let locale = current_locale(app);
    let locale_code = match locale {
        i18n::Locale::Zh => "zh-CN",
        i18n::Locale::En => "en-US",
    };
    let stats_unit = current_stats_unit(app);
    let script = format!(
        "{} window.__CC_LOCALE__ = {}; window.__CC_STATS_UNIT__ = {}; window.__CC_TRAY_I18N__ = {};",
        port_script(port, token),
        serde_json::to_string(locale_code).unwrap_or_else(|_| "\"zh-CN\"".into()),
        serde_json::to_string(stats_unit).unwrap_or_else(|_| "\"compact\"".into()),
        i18n::native_value(locale, &["tray"])
    );

    let win = WebviewWindowBuilder::new(app, TRAY_POPUP, WebviewUrl::App("tray.html".into()))
        .title("Capypara")
        .inner_size(POPUP_WIDTH, 420.0)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        // 与主窗口同一套透明语义：玻璃来自原生视图，页面根节点保持透明
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(true)
        .visible(false)
        .theme(Some(theme_of(dark)))
        .initialization_script(&script)
        .build()?;

    apply_popup_background(&win, dark);

    // 失焦即收起（和系统菜单一致）。点托盘图标时窗口也会先失焦，
    // 这里记下时间，交给 toggle 判断「这次点击是收起还是打开」。
    let handle = app.clone();
    let win_for_event = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Focused(false) = event {
            if win_for_event.is_visible().unwrap_or(false) {
                let _ = win_for_event.hide();
                if let Some(state) = handle.try_state::<TrayPopupState>() {
                    if let Ok(mut t) = state.hidden_by_blur.lock() {
                        *t = Some(Instant::now());
                    }
                }
            }
        }
    });

    Ok(win)
}

/// 独立小浮窗：和托盘弹窗共用 tray.html，但启动即进入 mini 模式。
/// 常驻隐藏，由大浮窗的「缩小」打开；失焦不收起，整窗可拖动。
fn build_mini_popup(app: &tauri::AppHandle, port: u16, token: &str) -> tauri::Result<WebviewWindow> {
    let dark = system_is_dark();
    let locale = current_locale(app);
    let locale_code = match locale {
        i18n::Locale::Zh => "zh-CN",
        i18n::Locale::En => "en-US",
    };
    let stats_unit = current_stats_unit(app);
    let script = format!(
        "{} window.__CC_WINDOW__ = \"mini\"; window.__CC_START_MODE__ = \"mini\"; \
         window.__CC_LOCALE__ = {}; window.__CC_STATS_UNIT__ = {}; window.__CC_TRAY_I18N__ = {};",
        port_script(port, token),
        serde_json::to_string(locale_code).unwrap_or_else(|_| "\"zh-CN\"".into()),
        serde_json::to_string(stats_unit).unwrap_or_else(|_| "\"compact\"".into()),
        i18n::native_value(locale, &["tray"])
    );

    let win = WebviewWindowBuilder::new(app, MINI_POPUP, WebviewUrl::App("tray.html".into()))
        .title("Capypara")
        .inner_size(MINI_WIDTH, MINI_HEIGHT)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(true)
        .visible(false)
        .theme(Some(theme_of(dark)))
        .initialization_script(&script)
        .build()?;

    apply_popup_background(&win, dark);

    // 用户拖动结束后按到左右边缘的距离吸附；程序化定位（打开 / 尺寸变化）
    // 也走 Moved，但 moved 为 false 时会被忽略。
    let handle = app.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Moved(_) = event {
            schedule_mini_dock_check(&handle);
        }
    });

    Ok(win)
}

fn stored_popup_height(app: &tauri::AppHandle) -> f64 {
    app.try_state::<TrayPopupState>()
        .and_then(|state| state.height.lock().ok().map(|h| *h))
        .filter(|h| *h > 0.0)
        .unwrap_or(420.0)
        .clamp(POPUP_MIN_HEIGHT, POPUP_MAX_HEIGHT)
}

fn mini_popup_width(app: &tauri::AppHandle) -> f64 {
    app.try_state::<MiniPopupState>()
        .and_then(|state| state.width.lock().ok().map(|w| *w))
        .filter(|w| *w > 0.0)
        .unwrap_or(MINI_WIDTH)
        .clamp(MINI_MIN_WIDTH, MINI_MAX_WIDTH)
}

fn mini_popup_height(app: &tauri::AppHandle) -> f64 {
    app.try_state::<MiniPopupState>()
        .and_then(|state| state.height.lock().ok().map(|h| *h))
        .filter(|h| *h > 0.0)
        .unwrap_or(MINI_HEIGHT)
        .clamp(MINI_MIN_HEIGHT, MINI_MAX_HEIGHT)
}

fn mini_popup_dock(app: &tauri::AppHandle) -> Option<MiniDock> {
    app.try_state::<MiniPopupState>()
        .and_then(|state| state.dock.lock().ok().and_then(|d| *d))
}

/// 告诉页面当前贴边方向；页面据此切换单列布局并重新上报宽高。
fn notify_mini_dock(win: &WebviewWindow, dock: Option<MiniDock>) {
    let side = match dock {
        Some(MiniDock::Left) => "left",
        Some(MiniDock::Right) => "right",
        None => "",
    };
    let script = format!(
        "window.__ccMiniDock && window.__ccMiniDock({});",
        serde_json::to_string(side).unwrap_or_else(|_| "\"\"".into())
    );
    let _ = win.eval(&script);
}

/// 按窗口当前所在的显示器判断要不要贴边：离左/右工作区边缘 32px 内就吸附。
/// 只改位置与页面布局，尺寸交给页面重排后经 mini_popup_resize 回传。
fn settle_mini_dock(app: &tauri::AppHandle) {
    let Some(win) = app.get_webview_window(MINI_POPUP) else {
        return;
    };
    if !win.is_visible().unwrap_or(false) {
        return;
    }
    let Some(monitor) = win.current_monitor().ok().flatten() else {
        return;
    };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let (pos, size) = match (win.outer_position(), win.outer_size()) {
        (Ok(pos), Ok(size)) => (pos, size),
        _ => return,
    };
    // 按下后原地松手（单击）不改变贴边状态，避免点一下就重排
    let origin = app
        .try_state::<MiniPopupState>()
        .and_then(|state| state.drag_origin.lock().ok().and_then(|origin| *origin));
    if origin == Some((pos.x, pos.y)) {
        return;
    }

    let left = area.position.x as f64;
    let top = area.position.y as f64;
    let right = left + area.size.width as f64;
    let bottom = top + area.size.height as f64;
    let gap_left = (pos.x as f64 - left) / scale;
    let gap_right = (right - (pos.x as f64 + size.width as f64)) / scale;

    let dock = if gap_left <= MINI_DOCK_THRESHOLD && gap_left <= gap_right {
        Some(MiniDock::Left)
    } else if gap_right <= MINI_DOCK_THRESHOLD {
        Some(MiniDock::Right)
    } else {
        None
    };

    let previous = mini_popup_dock(app);
    if let Some(state) = app.try_state::<MiniPopupState>() {
        if let Ok(mut stored) = state.dock.lock() {
            *stored = dock;
        }
    }
    if previous != dock {
        notify_mini_dock(&win, dock);
    }

    // 贴边时横向完全贴住工作区，纵向限制在屏幕内（贴边后变高也不出界）
    if let Some(side) = dock {
        let target_x = match side {
            MiniDock::Left => left,
            MiniDock::Right => right - size.width as f64,
        };
        let margin = 8.0 * scale;
        let y = (pos.y as f64)
            .min(bottom - size.height as f64 - margin)
            .max(top + margin);
        if (pos.x as f64 - target_x).abs() > 1.0 || (pos.y as f64 - y).abs() > 1.0 {
            let _ = win.set_position(Position::Physical(PhysicalPosition::new(
                target_x.round() as i32,
                y.round() as i32,
            )));
        }
    }
}

/// 贴边后页面重排出新的宽高，窗口保持贴住同一边（右侧贴边时向左扩展）。
fn place_mini_docked(win: &WebviewWindow, side: MiniDock, width: f64, height: f64) {
    let Some(monitor) = win.current_monitor().ok().flatten() else {
        let _ = win.set_size(Size::Logical(LogicalSize::new(width, height)));
        return;
    };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let left = area.position.x as f64;
    let top = area.position.y as f64;
    let right = left + area.size.width as f64;
    let bottom = top + area.size.height as f64;
    let width_px = (width * scale).round().max(1.0);
    let height_px = (height * scale).round().max(1.0);
    let margin = 8.0 * scale;

    let x = match side {
        MiniDock::Left => left,
        MiniDock::Right => right - width_px,
    };
    let current_y = win.outer_position().map(|p| p.y as f64).unwrap_or(top);
    let y = current_y.min(bottom - height_px - margin).max(top + margin);

    // 先定位再设逻辑尺寸：右侧贴边时 x 依赖新宽度
    let _ = win.set_position(Position::Physical(PhysicalPosition::new(
        x.round() as i32,
        y.round() as i32,
    )));
    let _ = win.set_size(Size::Logical(LogicalSize::new(width, height)));
}

/// 拖动停止 320ms 后再结算贴边。原生拖动可能阻塞事件线程，
/// 所以不能只在 drag 结束时判断，移动事件每次都会把计时往后推。
fn schedule_mini_dock_check(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<MiniPopupState>() else {
        return;
    };
    let moved = state.moved.lock().map(|m| *m).unwrap_or(false);
    if !moved {
        return;
    }
    if let Ok(mut last) = state.last_move.lock() {
        *last = Some(Instant::now());
    }
    {
        let mut running = match state.dock_watcher.lock() {
            Ok(running) => running,
            Err(_) => return,
        };
        if *running {
            return;
        }
        *running = true;
    }

    let handle = app.clone();
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_millis(120));
            let Some(state) = handle.try_state::<MiniPopupState>() else {
                break;
            };
            if !state.moved.lock().map(|m| *m).unwrap_or(false) {
                break;
            }
            let settled = state
                .last_move
                .lock()
                .ok()
                .and_then(|last| *last)
                .map(|last| last.elapsed() >= Duration::from_millis(320))
                .unwrap_or(true);
            if !settled {
                continue;
            }
            settle_mini_dock(&handle);
            break;
        }
        if let Some(state) = handle.try_state::<MiniPopupState>() {
            if let Ok(mut running) = state.dock_watcher.lock() {
                *running = false;
            }
        }
    });
}

/// 按托盘图标位置摆窗口：默认右对齐图标、向下展开；图标在下半屏（Windows 任务栏、
/// 底部状态栏）时改为向上展开，并保证整个窗口落在这块屏幕的工作区内。
fn place_popup_near_anchor(
    win: &WebviewWindow,
    app: &tauri::AppHandle,
    anchor: TrayAnchor,
    width: f64,
    height: f64,
) {
    let monitor = monitor_at(app, anchor.x, anchor.y);
    let scale = monitor.as_ref().map(|m| m.scale_factor()).unwrap_or(1.0);
    let (work_x, work_y, work_w, work_h) = monitor
        .as_ref()
        .map(|m| {
            let area = m.work_area();
            (
                area.position.x as f64,
                area.position.y as f64,
                area.size.width as f64,
                area.size.height as f64,
            )
        })
        .unwrap_or((0.0, 0.0, 1920.0, 1080.0));

    let width_px = (width * scale).round().max(1.0);
    let height_px = (height * scale).round().max(1.0);
    let gap = POPUP_GAP * scale;
    let margin = 8.0 * scale;

    let icon_mid = anchor.y + anchor.height / 2.0;
    let open_down = icon_mid < work_y + work_h / 2.0;
    let y = if open_down {
        anchor.y + anchor.height + gap
    } else {
        anchor.y - height_px - gap
    };
    let x = anchor.x + anchor.width - width_px;
    let x = x.min(work_x + work_w - width_px - margin).max(work_x + margin);
    let y = y.min(work_y + work_h - height_px - margin).max(work_y + margin);

    // 先移动再设尺寸：跨显示器（不同 scale）时，窗口要先落到目标屏，
    // 逻辑尺寸才会按目标屏的 scale 换算，右对齐才不会偏。
    let _ = win.set_position(Position::Physical(PhysicalPosition::new(
        x.round() as i32,
        y.round() as i32,
    )));
    let _ = win.set_size(Size::Logical(LogicalSize::new(width, height)));
}

fn reposition_popup(app: &tauri::AppHandle) {
    let Some(win) = app.get_webview_window(TRAY_POPUP) else {
        return;
    };
    let Some(state) = app.try_state::<TrayPopupState>() else {
        return;
    };
    let Some(anchor) = state.anchor.lock().ok().and_then(|a| *a) else {
        return;
    };
    place_popup_near_anchor(&win, app, anchor, POPUP_WIDTH, stored_popup_height(app));
}

/// 小浮窗按最近一次点击的托盘图标定位；还没有锚点时居中。
fn position_mini_popup(app: &tauri::AppHandle) {
    let Some(win) = app.get_webview_window(MINI_POPUP) else {
        return;
    };
    let anchor = app
        .try_state::<TrayPopupState>()
        .and_then(|state| state.anchor.lock().ok().and_then(|a| *a));
    match anchor {
        Some(anchor) => place_popup_near_anchor(
            &win,
            app,
            anchor,
            mini_popup_width(app),
            mini_popup_height(app),
        ),
        None => {
            let _ = win.center();
        }
    }
}

/// 每次展开都重新注入语言（主窗口里可能刚改过），再让页面重载数据。
fn show_tray_popup(app: &tauri::AppHandle, anchor: TrayAnchor) {
    let Some(win) = app.get_webview_window(TRAY_POPUP) else {
        show_main(app);
        return;
    };

    let Some(state) = app.try_state::<TrayPopupState>() else {
        return;
    };
    if let Ok(mut a) = state.anchor.lock() {
        *a = Some(anchor);
    }
    if let Ok(mut t) = state.hidden_by_blur.lock() {
        *t = None;
    }

    let locale = current_locale(app);
    let locale_code = match locale {
        i18n::Locale::Zh => "zh-CN",
        i18n::Locale::En => "en-US",
    };
    let stats_unit = current_stats_unit(app);
    let script = format!(
        "window.__CC_LOCALE__ = {}; window.__CC_STATS_UNIT__ = {}; window.__CC_TRAY_I18N__ = {}; window.__ccTrayReload && window.__ccTrayReload();",
        serde_json::to_string(locale_code).unwrap_or_else(|_| "\"zh-CN\"".into()),
        serde_json::to_string(stats_unit).unwrap_or_else(|_| "\"compact\"".into()),
        i18n::native_value(locale, &["tray"])
    );
    let _ = win.eval(&script);

    // Windows 的亚克力色调跟外观走，展开前按当前系统外观刷新一次
    #[cfg(target_os = "windows")]
    apply_popup_background(&win, system_is_dark());

    reposition_popup(app);
    let _ = win.show();
    let _ = win.set_focus();
}

fn hide_popup_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window(TRAY_POPUP) {
        let _ = win.hide();
    }
}

/// 左键切换弹窗。点托盘时窗口可能已经因失焦隐藏，用 hidden_by_blur 的时间窗
/// 判断这次点击是不是「关掉它」的那一下。
fn toggle_tray_popup(app: &tauri::AppHandle, position: PhysicalPosition<f64>, rect: tauri::Rect) {
    let Some(win) = app.get_webview_window(TRAY_POPUP) else {
        show_main(app);
        return;
    };
    if win.is_visible().unwrap_or(false) {
        let _ = win.hide();
        return;
    }
    if let Some(state) = app.try_state::<TrayPopupState>() {
        if let Ok(t) = state.hidden_by_blur.lock() {
            if let Some(ts) = *t {
                if ts.elapsed() < Duration::from_millis(POPUP_TOGGLE_GRACE_MS) {
                    return;
                }
            }
        }
    }
    show_tray_popup(app, anchor_from_rect(app, position, rect));
}

// ==================== 弹窗 → Rust 的命令 ====================

/// 弹窗动作：底部「打开 Capypara / 退出」，顶部「重启网关」。
/// 重启会阻塞几百毫秒（sidecar RPC），放后台线程避免卡住页面；弹窗保持打开，
/// 页面轮询 getAutoRouteStatus 把状态从「重启中」刷回「运行中」。
#[tauri::command]
fn tray_popup_action(app: tauri::AppHandle, action: String) {
    match action.as_str() {
        "show-main" => {
            hide_popup_window(&app);
            show_main(&app);
        }
        "restart-gateway" => {
            let handle = app.clone();
            std::thread::spawn(move || restart_gateway(&handle));
        }
        "hide" => hide_popup_window(&app),
        "quit" => app.exit(0),
        _ => {}
    }
}

/// 页面渲染完内容后上报自身高度（逻辑像素），窗口随之变高/变矮。
/// 固定高度会在没有订阅时留一大块空白，原生菜单不会这样。
#[tauri::command]
fn tray_popup_resize(app: tauri::AppHandle, height: f64) {
    let h = height.clamp(POPUP_MIN_HEIGHT, POPUP_MAX_HEIGHT);
    if let Some(state) = app.try_state::<TrayPopupState>() {
        if let Ok(mut stored) = state.height.lock() {
            if (*stored - h).abs() < 0.5 {
                return;
            }
            *stored = h;
        }
    }
    let Some(win) = app.get_webview_window(TRAY_POPUP) else {
        return;
    };
    let _ = win.set_size(Size::Logical(LogicalSize::new(POPUP_WIDTH, h)));
    if win.is_visible().unwrap_or(false) {
        reposition_popup(&app);
    }
}

/// 自定义拖动区域按下时交给系统移动窗口（整窗可拖）
#[tauri::command]
fn tray_popup_drag(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window(TRAY_POPUP) {
        let _ = win.start_dragging();
    }
}

#[tauri::command]
fn tray_popup_hide(app: tauri::AppHandle) {
    hide_popup_window(&app);
}

// ==================== 小浮窗 → Rust 的命令 ====================

/// 大浮窗的「缩小」：收起大浮窗，打开独立小浮窗。
#[tauri::command]
fn mini_popup_open(app: tauri::AppHandle) {
    hide_popup_window(&app);
    let Some(win) = app.get_webview_window(MINI_POPUP) else {
        // 启动时创建失败时退回主窗口，避免按钮点了没反应
        show_main(&app);
        return;
    };
    if let Some(state) = app.try_state::<MiniPopupState>() {
        if let Ok(mut moved) = state.moved.lock() {
            *moved = false;
        }
        // 每次从大浮窗收起后重新展开都回到托盘旁的一行形态，恢复默认尺寸
        if let Ok(mut dock) = state.dock.lock() {
            *dock = None;
        }
        if let Ok(mut width) = state.width.lock() {
            *width = MINI_WIDTH;
        }
        if let Ok(mut height) = state.height.lock() {
            *height = MINI_HEIGHT;
        }
    }
    notify_mini_dock(&win, None);
    inject_mini_context(&app, &win);
    position_mini_popup(&app);
    let _ = win.show();
    let _ = win.set_focus();
}

/// 每次展开小浮窗都刷新语言与统计单位，再让页面重新拉一次数据。
fn inject_mini_context(app: &tauri::AppHandle, win: &WebviewWindow) {
    let locale = current_locale(app);
    let locale_code = match locale {
        i18n::Locale::Zh => "zh-CN",
        i18n::Locale::En => "en-US",
    };
    let stats_unit = current_stats_unit(app);
    let script = format!(
        "window.__CC_LOCALE__ = {}; window.__CC_STATS_UNIT__ = {}; window.__CC_TRAY_I18N__ = {}; \
         window.__ccMiniReload && window.__ccMiniReload();",
        serde_json::to_string(locale_code).unwrap_or_else(|_| "\"zh-CN\"".into()),
        serde_json::to_string(stats_unit).unwrap_or_else(|_| "\"compact\"".into()),
        i18n::native_value(locale, &["tray"])
    );
    let _ = win.eval(&script);
}

/// 关闭小浮窗只收起它，不碰大浮窗，也不打开主窗口。
#[tauri::command]
fn mini_popup_hide(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window(MINI_POPUP) {
        let _ = win.hide();
    }
}

#[tauri::command]
fn mini_popup_resize(app: tauri::AppHandle, width: f64, height: f64) {
    let w = width.clamp(MINI_MIN_WIDTH, MINI_MAX_WIDTH);
    let h = height.clamp(MINI_MIN_HEIGHT, MINI_MAX_HEIGHT);
    let Some(state) = app.try_state::<MiniPopupState>() else {
        return;
    };
    let mut changed = false;
    if let Ok(mut stored) = state.width.lock() {
        if (*stored - w).abs() >= 0.5 {
            *stored = w;
            changed = true;
        }
    }
    if let Ok(mut stored) = state.height.lock() {
        if (*stored - h).abs() >= 0.5 {
            *stored = h;
            changed = true;
        }
    }
    if !changed {
        return;
    }
    let Some(win) = app.get_webview_window(MINI_POPUP) else {
        return;
    };
    // 贴边时页面会从一行切到单列，宽高都变；保持吸附在原来那一侧
    if let Some(side) = mini_popup_dock(&app) {
        place_mini_docked(&win, side, w, h);
        return;
    }
    let moved = app
        .try_state::<MiniPopupState>()
        .and_then(|state| state.moved.lock().ok().map(|m| *m))
        .unwrap_or(false);
    // 没被拖过就继续贴着托盘，避免首次量出真实宽度后留出偏移
    let anchor = app
        .try_state::<TrayPopupState>()
        .and_then(|state| state.anchor.lock().ok().and_then(|a| *a));
    match anchor {
        Some(anchor) if !moved => place_popup_near_anchor(&win, &app, anchor, w, h),
        _ => {
            let _ = win.set_size(Size::Logical(LogicalSize::new(w, h)));
        }
    }
}

#[tauri::command]
fn mini_popup_drag(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window(MINI_POPUP) {
        let origin = win.outer_position().ok().map(|p| (p.x, p.y));
        if let Some(state) = app.try_state::<MiniPopupState>() {
            if let Ok(mut moved) = state.moved.lock() {
                *moved = true;
            }
            if let Ok(mut stored) = state.drag_origin.lock() {
                *stored = origin;
            }
        }
        let _ = win.start_dragging();
    }
    // 原生拖动可能不派发 Moved（或返回时已经拖完），这里补一次结算
    schedule_mini_dock_check(&app);
}

/// 小浮窗的「放大」：回到大浮窗（主窗口仍从大浮窗底部进入）。
#[tauri::command]
fn mini_popup_expand(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window(MINI_POPUP) {
        let _ = win.hide();
    }
    let anchor = app
        .try_state::<TrayPopupState>()
        .and_then(|state| state.anchor.lock().ok().and_then(|a| *a));
    match anchor {
        Some(anchor) => show_tray_popup(&app, anchor),
        None => {
            if let Some(win) = app.get_webview_window(TRAY_POPUP) {
                let _ = win.center();
                let _ = win.show();
                let _ = win.set_focus();
            } else {
                show_main(&app);
            }
        }
    }
}

/// 设置 → 客户端 → 开机自启：当前是否已注册（以系统里的实际状态为准，不另存 DB）。
#[tauri::command]
fn get_autostart(app: tauri::AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

/// macOS 上读取 plist 的 `ProgramArguments[0]`（第一个 `<string>` 就是可执行文件路径）。
/// 只做粗糙的文本扫描：plist 由 launchd / auto-launch 生成，格式固定，
/// 为此拉一个 plist 解析依赖不值得。
#[cfg(target_os = "macos")]
fn launch_agent_program(path: &std::path::Path) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let marker = "<key>ProgramArguments</key>";
    let after = &raw[raw.find(marker)? + marker.len()..];
    let start = after.find("<string>")? + "<string>".len();
    let end = after[start..].find("</string>")? + start;
    Some(after[start..end].trim().to_string())
}

/// macOS 上卸载 launchd 里已加载的 job（目标不存在时 `bootout` 才会真正清掉注册）。
#[cfg(target_os = "macos")]
fn bootout_launch_agent(label: &str) {
    let uid = std::process::Command::new("id")
        .arg("-u")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if uid.is_empty() {
        return;
    }
    let mut cmd = std::process::Command::new("launchctl");
    cmd.args(["bootout", &format!("gui/{uid}/{label}")]);
    let _ = cmd.output();
}

/// 开机自启项按产品名登记（macOS 的 `LaunchAgents/<名字>.plist`、Windows 的 `Run` 值名）。
/// 历史上换过两次名字，旧项仍指向已经不存在的安装路径：
///   1. `AgentDeck.plist` / `agentdeck.plist` → 3.x
///   2. `CCConfig.plist` / `ccconfig.plist` → 2.x，`Capypara.plist` → 旧产品名（1.x / 2.x 早中期）
///   3. `capypara.plist` → 当前 crate 名
/// 启动时逐个校验 `ProgramArguments[0]` 是否还指向存在的路径；失效就 `launchctl bootout`、
/// 删除 plist；只要用户此前确实开过自启（任一旧 plist 存在或 autolaunch 已启用），
/// 再按当前名字重新 `enable()` 一次。Windows 侧保留 `HKCU\...\Run` 的同款处理。
fn migrate_legacy_autostart(app: &tauri::AppHandle) {
    use tauri_plugin_autostart::ManagerExt;

    #[cfg(target_os = "macos")]
    {
        let dir = home_dir().join("Library/LaunchAgents");
        let manager = app.autolaunch();
        let mut was_enabled = manager.is_enabled().unwrap_or(false);
        // 当前名字的 plist 也校验一次：它可能指向被移动 / 删除的旧安装位置
        let mut stale: Vec<(std::path::PathBuf, String)> = Vec::new();
        for name in std::iter::once(PRODUCT_NAME).chain(LEGACY_AUTOSTART_NAMES.iter().copied()) {
            let plist = dir.join(format!("{name}.plist"));
            if !plist.is_file() {
                continue;
            }
            let program = launch_agent_program(&plist);
            let alive = program
                .as_deref()
                .map(|p| std::path::Path::new(p).exists())
                .unwrap_or(false);
            if alive {
                continue;
            }
            if name != PRODUCT_NAME {
                was_enabled = true;
            }
            stale.push((
                plist,
                program.unwrap_or_else(|| "<unreadable>".to_string()),
            ));
        }

        for (plist, program) in stale {
            let label = plist
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            bootout_launch_agent(&label);
            match std::fs::remove_file(&plist) {
                Ok(()) => log_event(&format!(
                    "已清理失效的开机自启项 {label}（目标不存在：{program}）"
                )),
                Err(e) => log_event(&format!("删除失效自启项 {label} 失败：{e}")),
            }
        }

        if was_enabled {
            match manager.enable() {
                Ok(()) => log_event(&format!("已按当前安装路径重新登记开机自启（{PRODUCT_NAME}）")),
                Err(e) => log_event(&format!("重新登记开机自启失败：{e}（用户可在设置里手动开关一次）")),
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
        let manager = app.autolaunch();
        let mut was_enabled = manager.is_enabled().unwrap_or(false);
        for name in LEGACY_AUTOSTART_NAMES {
            let mut query = std::process::Command::new("reg");
            query.args(["query", RUN_KEY, "/v", name]);
            node_runtime::hide_console(&mut query);
            if !query.output().map(|o| o.status.success()).unwrap_or(false) {
                continue;
            }
            was_enabled = true;
            let mut delete = std::process::Command::new("reg");
            delete.args(["delete", RUN_KEY, "/v", name, "/f"]);
            node_runtime::hide_console(&mut delete);
            let _ = delete.status();
            log_event(&format!("已清理历史开机自启项 {name}"));
        }
        if was_enabled {
            let _ = manager.enable();
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = app;
}

/// 写入 / 移除开机自启项。失败原因原样回传前端展示（权限、路径异常等）。
#[tauri::command]
fn set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let manager = app.autolaunch();
    if enabled {
        manager.enable()
    } else {
        manager.disable()
    }
    .map_err(|e| e.to_string())
}

/// 设置 → 客户端 → 隐藏 Dock 图标（仅 macOS 显示；其他平台恒为 false）。
#[tauri::command]
fn get_hide_dock_icon() -> bool {
    read_client_prefs().hide_dock_icon
}

#[tauri::command]
fn set_hide_dock_icon(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let mut prefs = read_client_prefs();
    let previous = prefs.hide_dock_icon;
    prefs.hide_dock_icon = enabled;
    write_client_prefs(&prefs)?;

    #[cfg(target_os = "macos")]
    if let Err(e) = app.set_dock_visibility(!enabled) {
        // 切换失败时回滚已保存的值，避免下次启动与当前状态不一致
        prefs.hide_dock_icon = previous;
        let _ = write_client_prefs(&prefs);
        return Err(format!("切换 Dock 图标失败: {e}"));
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (&app, enabled);

    Ok(())
}

/// 设置 → 关于 → 检查更新。端点与公钥来自 tauri.conf.json 的 `plugins.updater`。
#[tauri::command]
async fn check_update(app: tauri::AppHandle) -> Result<UpdateCheck, String> {
    let current_version = app.package_info().version.to_string();
    let updater = app.updater().map_err(|e| e.to_string())?;
    match updater.check().await {
        Ok(Some(update)) => Ok(UpdateCheck {
            available: true,
            current_version,
            version: Some(update.version.clone()),
            notes: update.body.clone(),
            date: update.date.map(|d| d.to_string()),
        }),
        Ok(None) => Ok(UpdateCheck {
            available: false,
            current_version,
            version: None,
            notes: None,
            date: None,
        }),
        Err(e) => Err(e.to_string()),
    }
}

/// 下载并安装更新。下载进度写入 UpdateState，前端用 get_update_progress 轮询。
/// macOS 安装完成后需调用 restart_app；Windows 由安装器负责重启应用。
#[tauri::command]
async fn install_update(app: tauri::AppHandle) -> Result<(), String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let update = updater
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "No update available".to_string())?;

    set_update_progress(&app, "downloading", 0, None);
    let progress_app = app.clone();
    let install_app = app.clone();
    let result = update
        .download_and_install(
            move |downloaded, total| {
                set_update_progress(&progress_app, "downloading", downloaded as u64, total);
            },
            move || {
                set_update_progress(&install_app, "installing", 0, None);
            },
        )
        .await;

    match result {
        Ok(()) => {
            set_update_progress(&app, "ready", 0, None);
            Ok(())
        }
        Err(e) => {
            set_update_progress(&app, "error", 0, None);
            Err(e.to_string())
        }
    }
}

#[tauri::command]
fn get_update_progress(state: tauri::State<UpdateState>) -> UpdateProgress {
    state
        .progress
        .lock()
        .map(|progress| progress.clone())
        .unwrap_or_default()
}

/// 重启应用，让 macOS 已替换的 .app 生效。
#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    app.restart();
}

/// 引导页展示的失败原因：`kind` 决定标题（node = 没找到 Node，sidecar = 起不来），
/// `reason` / `tried` 让用户不必翻日志就能看到实际原因。
fn build_guide_window(
    app: &tauri::AppHandle,
    fail: serde_json::Value,
) -> tauri::Result<()> {
    let dark = system_is_dark();
    let locale = current_locale(app);
    let locale_code = match locale {
        i18n::Locale::Zh => "zh-CN",
        i18n::Locale::En => "en-US",
    };
    let kind = fail
        .get("kind")
        .and_then(|value| value.as_str())
        .unwrap_or("node");
    let title_key = if kind == "sidecar" {
        "titleStartupFailed"
    } else {
        "title"
    };
    let title = i18n::native(locale, &["guide", title_key]);
    WebviewWindowBuilder::new(app, GUIDE_WINDOW, WebviewUrl::App("guide.html".into()))
        .title(title)
        .inner_size(720.0, 560.0)
        .center()
        .theme(Some(if dark {
            tauri::Theme::Dark
        } else {
            tauri::Theme::Light
        }))
        .initialization_script(&format!(
            "window.__CC_LOCALE__ = {}; window.__CC_GUIDE__ = {}; window.__CC_FAIL__ = {};",
            serde_json::to_string(locale_code).unwrap_or_else(|_| "\"zh-CN\"".into()),
            i18n::native_value(locale, &["guide"]),
            fail
        ))
        .build()?;
    Ok(())
}

/// 启动期事件：同时写 stderr 与 sidecar.log。
///
/// Finder 启动时用户看不到 stderr，引导页又指向 sidecar.log，所以关键步骤（数据目录搬迁、
/// 自启迁移、Node 探测、sidecar 就绪）都要落盘。前缀统一 `[capypara]`，与 sidecar 进程
/// 自己写的 `[sidecar]` 行并列，排查时能分清是谁说的。
fn log_event(line: &str) {
    eprintln!("[capypara] {line}");
    let dir = log_dir();
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("sidecar.log"))
    {
        use std::io::Write;
        let _ = writeln!(f, "[capypara] {line}");
    }
}

/// 启动失败时把原因追加到 sidecar.log（引导页也指到这个文件）。
fn log_startup_failure(line: &str) {
    log_event(line);
}

/// 当前界面语言：优先读本机文档 locale_<nativeId>，再回退旧共享档 / 系统语言。
/// 走 /rpc 而不是直接读 db/ 下的文档文件：由 sidecar 统一解析文档语义（含旧档回退）。
fn current_locale(app: &tauri::AppHandle) -> i18n::Locale {
    let native_id = sidecar_rpc(app, "__utools.getNativeId")
        .and_then(|v| v.get("value").and_then(|x| x.as_str()).map(str::to_string))
        .filter(|id| !id.is_empty());
    let doc_id = match &native_id {
        Some(id) => format!("locale_{id}"),
        None => "locale".to_string(),
    };

    if let Some(locale) = read_locale_doc(app, &doc_id) {
        return locale;
    }

    // 本机尚无记录：回退迁移前 / 更早一代的本机档与旧共享档（只作迁移种子）
    if let Some(id) = &native_id {
        for prefix in LEGACY_LOCALE_DOC_PREFIXES {
            if let Some(locale) = read_locale_doc(app, &format!("{prefix}_{id}")) {
                return locale;
            }
        }
        if let Some(locale) = read_locale_doc(app, &format!("{LEGACY_SWITCH_LOCALE_DOC}_{id}")) {
            return locale;
        }
    }
    if doc_id != "locale" {
        for id in LEGACY_LOCALE_DOC_PREFIXES {
            if let Some(locale) = read_locale_doc(app, id) {
                return locale;
            }
        }
        if let Some(locale) = read_locale_doc(app, LEGACY_SWITCH_LOCALE_DOC) {
            return locale;
        }
    }

    i18n::system_locale()
}

/// 读一条语言文档；没有记录 / 值未知（'system'）时返回 None
fn read_locale_doc(app: &tauri::AppHandle, doc_id: &str) -> Option<i18n::Locale> {
    let doc = sidecar_rpc_args(app, "__utools.db.get", serde_json::json!([doc_id]));
    let preference = json_at(&doc, &["locale"]).and_then(|v| v.as_str());
    i18n::from_preference(preference)
}

/// 托盘统计单位：优先读本机文档 stats_unit_<nativeId>；缺省 K/M/B。
/// 与主窗口 useUnitFormat 写的是同一份文档，切换后下次展开托盘即生效。
fn current_stats_unit(app: &tauri::AppHandle) -> &'static str {
    let native_id = sidecar_rpc(app, "__utools.getNativeId")
        .and_then(|v| v.get("value").and_then(|x| x.as_str()).map(str::to_string))
        .filter(|id| !id.is_empty());
    let doc_id = match &native_id {
        Some(id) => format!("stats_unit_{id}"),
        None => "stats_unit".to_string(),
    };
    let doc = sidecar_rpc_args(app, "__utools.db.get", serde_json::json!([doc_id]));
    if json_at(&doc, &["unit"]).is_some() {
        return unit_of(&doc);
    }
    // 库迁移尚未跑完时（引导页先于 sidecar），回退 3.x / 2.x 的文档
    if let Some(id) = &native_id {
        for prefix in LEGACY_STATS_UNIT_DOC_PREFIXES {
            let legacy = sidecar_rpc_args(
                app,
                "__utools.db.get",
                serde_json::json!([format!("{prefix}_{id}")]),
            );
            if json_at(&legacy, &["unit"]).is_some() {
                return unit_of(&legacy);
            }
        }
    }
    for prefix in LEGACY_STATS_UNIT_DOC_PREFIXES {
        let shared = sidecar_rpc_args(
            app,
            "__utools.db.get",
            serde_json::json!([prefix]),
        );
        if json_at(&shared, &["unit"]).is_some() {
            return unit_of(&shared);
        }
    }
    unit_of(&None)
}

/// 从 stats_unit 文档取口径；缺省 K/M/B。
fn unit_of(doc: &Option<serde_json::Value>) -> &'static str {
    match json_at(doc, &["unit"]).and_then(|v| v.as_str()) {
        Some("cn") => "cn",
        _ => "compact",
    }
}

// ==================== sidecar 同步 RPC（语言档 / 重启网关） ====================
// 只读几个值，不值得为此引入 HTTP 库：本地 127.0.0.1 短连接 + 手写最小 HTTP/1.1 请求，
// 响应体用 serde_json 解析（services 的同步方法直接回 {ok:true,value:...}）。
// 托盘弹窗的数据不走这里 —— 页面自己用 fetch 调 /rpc，异步方法走 /rpc-poll。
fn sidecar_rpc(app: &tauri::AppHandle, method: &str) -> Option<serde_json::Value> {
    sidecar_rpc_args(app, method, serde_json::json!([]))
}

fn sidecar_rpc_args(
    app: &tauri::AppHandle,
    method: &str,
    args: serde_json::Value,
) -> Option<serde_json::Value> {
    let state = app.try_state::<AppState>()?;
    let (port, token) = {
        let guard = state.sidecar.lock().ok()?;
        let s = guard.as_ref()?;
        (s.port, s.token.clone())
    };
    let body = serde_json::json!({ "method": method, "args": args }).to_string();
    let req = format!(
        "POST /rpc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Capypara-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(400)).ok()?;
    stream.set_read_timeout(Some(Duration::from_millis(800))).ok()?;
    stream.write_all(req.as_bytes()).ok()?;
    let mut resp = String::new();
    stream.read_to_string(&mut resp).ok()?;
    let payload = resp.split("\r\n\r\n").nth(1)?;
    serde_json::from_str(payload).ok()
}

/// 从 {ok:true,value:{...}} 里按路径取布尔/数值；取不到就按 false / 0 兜底
fn json_bool(v: &Option<serde_json::Value>, path: &[&str]) -> bool {
    json_at(v, path).and_then(|x| x.as_bool()).unwrap_or(false)
}

fn json_at<'a>(v: &'a Option<serde_json::Value>, path: &[&str]) -> Option<&'a serde_json::Value> {
    let mut cur = v.as_ref()?.get("value")?;
    for key in path {
        cur = cur.get(*key)?;
    }
    Some(cur)
}

/// 「重启网关」：停掉网关服务再起来（不重启 sidecar 进程）；未开启时直接带用户去主窗口
fn restart_gateway(app: &tauri::AppHandle) {
    let config = sidecar_rpc(app, "readAutoRouteConfig");
    if !json_bool(&config, &["enabled"]) {
        // 网关没开时重启没有意义：收起弹窗并带用户去主窗口开启
        hide_popup_window(app);
        show_main(app);
        return;
    }
    // stopAutoRoute 同步；startAutoRoute 返回 Promise（sidecar 走异步通道），这里不等结果
    let _ = sidecar_rpc(app, "stopAutoRoute");
    let _ = sidecar_rpc(app, "startAutoRoute");
}

/// 托盘图标事件分发：左键切换自定义弹窗，右键直接开主窗口。
fn handle_tray_event(tray: &TrayIcon, event: TrayIconEvent) {
    match event {
        TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            position,
            rect,
            ..
        } => toggle_tray_popup(tray.app_handle(), position, rect),
        // 右键：直接打开主窗口（不进弹窗）
        TrayIconEvent::Click {
            button: MouseButton::Right,
            button_state: MouseButtonState::Up,
            ..
        } => {
            hide_popup_window(tray.app_handle());
            show_main(tray.app_handle());
        }
        _ => {}
    }
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
        show_main_window(&win);
        return;
    }
    if let Some(win) = app.get_webview_window(GUIDE_WINDOW) {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// 重建 sidecar 并用 eval 更新页面里的端口/token（bridge 每次调用动态读取这两个全局）
/// 启动 sidecar，失败重试一次。
/// 启动阶段偶发的一次失败（旧实例还在收尾、端口/健康检查抢跑）不该直接弹引导页。
fn start_sidecar_with_retry(node: &std::path::Path, dir: &PathBuf) -> Result<Sidecar, String> {
    let mut last = String::new();
    for attempt in 1..=2 {
        match Sidecar::start(node, dir, Some(&data_dir())) {
            Ok(s) => return Ok(s),
            Err(e) => {
                last = e;
                if attempt < 2 {
                    log_startup_failure(&format!(
                        "sidecar 启动失败（第 {attempt} 次，1s 后重试）: {last}"
                    ));
                    std::thread::sleep(Duration::from_millis(1000));
                }
            }
        }
    }
    Err(last)
}

fn restart_sidecar(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let Some(node) = state.node.clone() else {
        eprintln!("[capypara] Node 未就绪，无法重启 sidecar");
        return;
    };
    let dir = state.sidecar_dir.clone();

    if let Ok(mut guard) = state.sidecar.lock() {
        if let Some(mut old) = guard.take() {
            old.stop();
        }
    }

    match Sidecar::start(&node.path, &dir, Some(&data_dir())) {
        Ok(started) => {
            let port = started.port;
            let token = started.token.clone();
            if let Ok(mut guard) = state.sidecar.lock() {
                *guard = Some(started);
            }
            if let Some(win) = app.get_webview_window(MAIN_WINDOW) {
                let _ = win.eval(&port_script(port, &token));
            } else {
                // 上次启动只剩引导页：重建主窗口并关掉引导页，不用让用户重开应用
                if build_main_window(app, port, &token, true).is_ok() {
                    if let Some(guide) = app.get_webview_window(GUIDE_WINDOW) {
                        let _ = guide.close();
                    }
                }
            }
            // 弹窗页面同样拿着旧端口/token，重启后要刷新；首次启动失败时弹窗可能还没建
            if let Some(popup) = app.get_webview_window(TRAY_POPUP) {
                let _ = popup.eval(&port_script(port, &token));
            } else if let Err(e) = build_tray_popup(app, port, &token) {
                eprintln!("[capypara] 托盘弹窗创建失败: {e}");
            }
            if let Some(mini) = app.get_webview_window(MINI_POPUP) {
                let _ = mini.eval(&port_script(port, &token));
            } else if let Err(e) = build_mini_popup(app, port, &token) {
                eprintln!("[capypara] 小浮窗创建失败: {e}");
            }
            eprintln!("[capypara] sidecar 已重启，端口 {port}");
        }
        Err(e) => eprintln!("[capypara] 重启 sidecar 失败: {e}"),
    }
}

fn setup_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    // 菜单栏图标：水豚 + 头顶橘子（透明底、不做模板染色）；
    // 应用图标是白底圆角方块，不能拿来当菜单栏图标。
    // 橘子颜色随网关状态切换：关闭橙 / 开启绿 / 请求报错闪红。
    let icon = tauri::image::Image::from_bytes(TRAY_ICON_OFF)?;

    // 不挂原生菜单：点击事件全部交给 handle_tray_event（左键弹自定义弹窗）
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| handle_tray_event(tray, event))
        .build(app)?;

    eprintln!(
        "[capypara] 托盘交互已配置：左键切换自定义弹窗（网关统计 + 订阅用量 + 动作），右键直接打开主窗口"
    );

    Ok(())
}

/// 切换托盘图标（水豚头顶橘子的颜色）
fn set_tray_icon(app: &tauri::AppHandle, bytes: &'static [u8]) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    match tauri::image::Image::from_bytes(bytes) {
        Ok(icon) => {
            if let Err(e) = tray.set_icon(Some(icon)) {
                eprintln!("[capypara] 切换托盘图标失败: {e}");
            }
        }
        Err(e) => eprintln!("[capypara] 托盘图标解码失败: {e}"),
    }
}

/// 网关状态同步到托盘图标：运行中 = 绿橘子，未运行 = 橙橘子；
/// 有请求报错时红橘子闪 700ms 再恢复。报错用 stats.requests 与 successes 的增量判断
/// （autoroute 所有失败响应都走 finish/recordStats，都会计入 requests 但不算 success）。
/// 网关重启的短暂停止做 2 次连续观察去抖，避免图标闪一下橙色。
fn spawn_gateway_tray_sync(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut base: Option<(u64, u64)> = None;
        let mut shown_running = false; // setup_tray 初始放的是关闭色
        let mut stopped_streak: u32 = 0;
        loop {
            std::thread::sleep(Duration::from_secs(1));
            let payload = sidecar_rpc(&app, "getAutoRouteStatus");
            let Some(value) = payload.as_ref().and_then(|p| p.get("value")) else {
                // sidecar 未就绪 / 重启中：丢基线，避免把统计归零误判成报错
                base = None;
                continue;
            };
            let running = value.get("running").and_then(|v| v.as_bool()).unwrap_or(false);
            let requests = value.pointer("/stats/requests").and_then(|v| v.as_u64()).unwrap_or(0);
            let successes = value.pointer("/stats/successes").and_then(|v| v.as_u64()).unwrap_or(0);

            let mut had_error = false;
            if let Some((base_req, base_suc)) = base {
                if requests >= base_req {
                    let new_req = requests - base_req;
                    let new_suc = successes.saturating_sub(base_suc);
                    had_error = new_req > new_suc;
                }
            }
            base = Some((requests, successes));

            let effective_running = if running {
                stopped_streak = 0;
                true
            } else {
                stopped_streak = stopped_streak.saturating_add(1);
                // 已经是关闭色就立刻保持；从运行中掉下来要连续两次确认才切橙
                if !shown_running {
                    false
                } else {
                    stopped_streak < 2
                }
            };

            if had_error {
                set_tray_icon(&app, TRAY_ICON_ERROR);
                std::thread::sleep(Duration::from_millis(700));
                set_tray_icon(
                    &app,
                    if effective_running { TRAY_ICON_ON } else { TRAY_ICON_OFF },
                );
                shown_running = effective_running;
            } else if effective_running != shown_running {
                set_tray_icon(
                    &app,
                    if effective_running { TRAY_ICON_ON } else { TRAY_ICON_OFF },
                );
                shown_running = effective_running;
            }
        }
    });
}

/// 后台健康监控 + 系统外观跟随：连续 3 次探活失败就尝试重启一次 sidecar
fn spawn_watchdog(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut failures = 0u32;
        let mut last_dark = system_is_dark();
        loop {
            std::thread::sleep(Duration::from_secs(5));

            // 系统外观变更后同步窗口 theme，WKWebView/WebView2 的 prefers-color-scheme 才会重算
            let dark = system_is_dark();
            if dark != last_dark {
                last_dark = dark;
                let t = theme_of(dark);
                for label in [MAIN_WINDOW, TRAY_POPUP] {
                    if let Some(win) = app.get_webview_window(label) {
                        let _ = win.set_theme(Some(t));
                    }
                }
            }

            let Some(state) = app.try_state::<AppState>() else {
                continue;
            };
            let port = state
                .sidecar
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|s| s.port));

            match port {
                Some(port) if sidecar::health_ok(port) => failures = 0,
                Some(_) => {
                    failures += 1;
                    eprintln!("[capypara] sidecar 健康检查失败 {failures}/3");
                    if failures >= 3 {
                        failures = 0;
                        eprintln!("[capypara] 触发自动重启 sidecar");
                        restart_sidecar(&app);
                    }
                }
                None => failures = 0,
            }
        }
    });
}

fn main() {
    tauri::Builder::default()
        .plugin(
            // 开机自启时静默进托盘：启动参数与设置的「客户端 → 开机自启」一致，
            // setup 里据此跳过主窗口的 show/focus。macOS 默认走 LaunchAgent。
            tauri_plugin_autostart::Builder::new()
                .arg(AUTOSTART_ARG)
                .build(),
        )
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            tray_popup_action,
            tray_popup_resize,
            tray_popup_hide,
            tray_popup_drag,
            mini_popup_open,
            mini_popup_hide,
            mini_popup_resize,
            mini_popup_drag,
            mini_popup_expand,
            get_autostart,
            set_autostart,
            get_hide_dock_icon,
            set_hide_dock_icon,
            check_update,
            install_update,
            get_update_progress,
            restart_app
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            // 由登录项拉起时不弹主窗口，只留托盘（网关继续工作）
            let launched_at_login = std::env::args().any(|arg| arg == AUTOSTART_ARG);
            // 最先搬数据目录：后续所有读写（含下面两处迁移）都依赖新路径
            migrate_data_dir();
            migrate_legacy_data();
            // 改名后，旧产品名登记的开机自启项指向旧路径，迁移到当前名字
            migrate_legacy_autostart(&handle);

            // macOS：按上次的客户端设置隐藏 Dock 图标。放在建窗口之前，
            // 否则启动瞬间会先出现 Dock 图标再消失。
            #[cfg(target_os = "macos")]
            let hide_dock_icon = read_client_prefs().hide_dock_icon;
            #[cfg(target_os = "macos")]
            if hide_dock_icon {
                if let Err(e) = handle.set_dock_visibility(false) {
                    eprintln!("[capypara] 隐藏 Dock 图标失败: {e}");
                }
            }

            let sidecar_dir = resolve_sidecar_dir(&handle);
            let (node, tried) = node_runtime::detect();

            match node.clone() {
                Some(rt) => {
                    log_event(&format!("使用 Node {} ({})", rt.version, rt.path.display()));
                }
                None => {
                    log_event("未找到可用 Node（>=18），尝试过的位置：");
                    for t in &tried {
                        log_event(&format!("  - {t}"));
                    }
                }
            }

            app.manage(AppState {
                sidecar: Mutex::new(None),
                node: node.clone(),
                sidecar_dir: sidecar_dir.clone(),
            });
            app.manage(TrayPopupState::default());
            app.manage(MiniPopupState::default());
            app.manage(UpdateState::default());

            // 托盘先建，保证即使 sidecar 起不来用户也有入口
            if let Err(e) = setup_tray(&handle) {
                eprintln!("[capypara] 托盘创建失败: {e}");
            }

            let Some(rt) = node else {
                log_startup_failure(&format!(
                    "未找到可用的 Node（>=18），已尝试：{}",
                    tried.join(" / ")
                ));
                build_guide_window(
                    &handle,
                    serde_json::json!({
                        "kind": "node",
                        "reason": format!("未找到可用的 Node（>=18）"),
                        "tried": tried,
                    }),
                )?;
                return Ok(());
            };

            match start_sidecar_with_retry(&rt.path, &sidecar_dir) {
                Ok(started) => {
                    let port = started.port;
                    let token = started.token.clone();
                    log_event(&format!(
                        "sidecar 就绪，端口 {port}，日志 {}",
                        started.log_path.display()
                    ));
                    if let Ok(mut guard) = app.state::<AppState>().sidecar.lock() {
                        *guard = Some(started);
                    }
                    build_main_window(&handle, port, &token, !launched_at_login)?;
                    // 再应用一次：Tao 的隐藏 Dock 会把「当时已存在」的窗口设为 canHide=false，
                    // 建窗口前调用时还没有窗口，这里补上，避免 Cmd+H 把主窗口藏起来。
                    #[cfg(target_os = "macos")]
                    if hide_dock_icon {
                        let _ = handle.set_dock_visibility(false);
                    }
                    // 弹窗常驻隐藏：页面在后台加载、量高度，首次点托盘零等待。
                    // 失败不致命：左键回落到直接打开主窗口。
                    if let Err(e) = build_tray_popup(&handle, port, &token) {
                        eprintln!("[capypara] 托盘弹窗创建失败（左键将打开主窗口）: {e}");
                    }
                    if let Err(e) = build_mini_popup(&handle, port, &token) {
                        eprintln!("[capypara] 小浮窗创建失败: {e}");
                    }
                    spawn_watchdog(handle.clone());
                    spawn_gateway_tray_sync(handle.clone());
                }
                Err(e) => {
                    log_startup_failure(&format!("sidecar 启动失败: {e}"));
                    build_guide_window(
                        &handle,
                        serde_json::json!({
                            "kind": "sidecar",
                            "reason": e,
                            "tried": tried,
                        }),
                    )?;
                }
            }

            Ok(())
        })
        // 关窗口只隐藏：网关需要常驻
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("Capypara 启动失败")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app.try_state::<AppState>() {
                    if let Ok(mut guard) = state.sidecar.lock() {
                        if let Some(mut s) = guard.take() {
                            s.stop();
                        }
                    }
                }
            }
        });
}

#[cfg(test)]
mod data_dir_tests {
    use super::*;

    /// 临时 HOME：每个用例独立，跑完删除（Drop 里删，断言失败也不会留垃圾）。
    struct TempHome(PathBuf);

    impl TempHome {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "capypara-main-rs-{tag}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn legacy(&self) -> PathBuf {
            self.0.join(LEGACY_DATA_DIR_NAME)
        }

        fn target(&self) -> PathBuf {
            self.0.join(DATA_DIR_NAME)
        }
    }

    impl Drop for TempHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn seed_legacy(home: &TempHome, docs: &[&str]) {
        let db = home.legacy().join("db");
        std::fs::create_dir_all(&db).unwrap();
        for name in docs {
            std::fs::write(db.join(format!("{name}.json")), format!("{{\"_id\":\"{name}\"}}")).unwrap();
        }
        std::fs::write(home.legacy().join("crypto.key"), "a".repeat(64)).unwrap();
        std::fs::write(home.legacy().join("runtime.json"), "{}").unwrap();
    }

    fn run(home: &TempHome) -> (DataDirMigrate, Vec<String>) {
        let mut lines: Vec<String> = Vec::new();
        let outcome = migrate_data_dir_in(&home.legacy(), &home.target(), &mut |line| {
            lines.push(line.to_string())
        });
        (outcome, lines)
    }

    fn aside_dirs(home: &TempHome) -> Vec<String> {
        std::fs::read_dir(&home.0)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with(".capypara.pre-migrate-"))
            .collect()
    }

    #[test]
    fn migrates_when_no_target_exists() {
        let home = TempHome::new("fresh");
        seed_legacy(&home, &["common_providers", "runtime_id"]);
        let (outcome, _) = run(&home);
        assert_eq!(outcome, DataDirMigrate::Migrated);
        assert!(!home.legacy().exists(), "旧目录应已搬走");
        assert_eq!(
            std::fs::read_dir(home.target().join("db")).unwrap().count(),
            2
        );
    }

    #[test]
    fn shell_with_only_crypto_key_is_moved_aside_then_migrated() {
        // 真实升级事故：~/.capypara 只有早期启动留下的一把 crypto.key
        let home = TempHome::new("shell-key");
        seed_legacy(&home, &["common_providers", "runtime_id"]);
        std::fs::create_dir_all(home.target()).unwrap();
        std::fs::write(home.target().join("crypto.key"), "b".repeat(64)).unwrap();

        let (outcome, lines) = run(&home);
        assert_eq!(outcome, DataDirMigrate::Migrated);
        assert!(lines.iter().any(|l| l.contains("空壳")));
        let aside = aside_dirs(&home);
        assert_eq!(aside.len(), 1, "残壳应被挪到 .pre-migrate-*：{aside:?}");
        // 被挪走的是假密钥，迁移后生效的是旧目录的真密钥
        let apart = home.0.join(&aside[0]).join("crypto.key");
        assert_eq!(std::fs::read_to_string(apart).unwrap(), "b".repeat(64));
        assert_eq!(
            std::fs::read_to_string(home.target().join("crypto.key")).unwrap(),
            "a".repeat(64)
        );
        assert!(!home.legacy().exists());
        assert_eq!(
            std::fs::read_dir(home.target().join("db")).unwrap().count(),
            2
        );
    }

    #[test]
    fn empty_or_junk_target_is_moved_aside_then_migrated() {
        for tag in ["shell-empty", "shell-junk"] {
            let home = TempHome::new(tag);
            seed_legacy(&home, &["common_providers"]);
            std::fs::create_dir_all(home.target()).unwrap();
            if tag == "shell-junk" {
                // logs/ 与 .DS_Store：目录存在但没有 db/、runtime.json、client.json
                std::fs::create_dir_all(home.target().join("logs")).unwrap();
                std::fs::write(home.target().join(".DS_Store"), b"junk").unwrap();
            }
            let (outcome, _) = run(&home);
            assert_eq!(outcome, DataDirMigrate::Migrated, "{tag}");
            assert_eq!(aside_dirs(&home).len(), 1, "{tag}：残壳应被挪开");
            assert_eq!(
                std::fs::read_dir(home.target().join("db")).unwrap().count(),
                1,
                "{tag}"
            );
        }
    }

    #[test]
    fn existing_real_data_is_skipped_and_never_overwritten() {
        let home = TempHome::new("existing");
        seed_legacy(&home, &["legacy_doc"]);
        let target_db = home.target().join("db");
        std::fs::create_dir_all(&target_db).unwrap();
        std::fs::write(target_db.join("new.json"), "{\"_id\":\"new\"}").unwrap();

        let (outcome, _) = run(&home);
        assert_eq!(outcome, DataDirMigrate::AlreadyHasData);
        assert!(home.legacy().exists(), "既有数据时不删旧目录");
        assert!(aside_dirs(&home).is_empty(), "既有数据时不挪目标目录");
        assert!(!target_db.join("legacy_doc.json").exists(), "不合并旧数据");
    }

    #[test]
    fn runtime_json_alone_counts_as_real_data() {
        let home = TempHome::new("runtime-only");
        seed_legacy(&home, &["legacy_doc"]);
        std::fs::create_dir_all(home.target()).unwrap();
        std::fs::write(home.target().join("runtime.json"), "{}").unwrap();
        assert_eq!(run(&home).0, DataDirMigrate::AlreadyHasData);
        assert!(home.legacy().exists());
    }

    #[test]
    fn second_run_is_idempotent() {
        let home = TempHome::new("idempotent");
        seed_legacy(&home, &["common_providers"]);
        assert_eq!(run(&home).0, DataDirMigrate::Migrated);

        let snapshot = std::fs::read_dir(home.target().join("db"))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| (e.file_name(), std::fs::read(e.path()).unwrap()))
            .collect::<Vec<_>>();
        // 旧目录已不存在：第二次只应看到「无旧目录」，不做任何事
        let (again, _) = run(&home);
        assert_eq!(again, DataDirMigrate::NoLegacy);
        assert!(aside_dirs(&home).len() <= 1, "第二次不再产生新的 .pre-migrate-*");
        let after = std::fs::read_dir(home.target().join("db"))
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| (e.file_name(), std::fs::read(e.path()).unwrap()))
            .collect::<Vec<_>>();
        assert_eq!(snapshot, after, "第二次启动不重写文档");
    }

    #[test]
    fn shell_that_cannot_be_moved_reports_partial_blocked() {
        // 残壳挪不开：把目标目录的父目录设成只读，rename 就会 EACCES
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let home = TempHome::new("blocked");
            seed_legacy(&home, &["common_providers"]);
            let parent = home.0.join("locked");
            std::fs::create_dir_all(&parent).unwrap();
            let target = parent.join("capypara");
            std::fs::create_dir_all(&target).unwrap();
            std::fs::write(target.join("crypto.key"), "b".repeat(64)).unwrap();
            std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o500)).unwrap();

            let mut lines: Vec<String> = Vec::new();
            let outcome =
                migrate_data_dir_in(&home.legacy(), &target, &mut |line| lines.push(line.to_string()));
            // 恢复权限，Drop 才能删掉临时目录
            std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o700)).unwrap();

            if outcome == DataDirMigrate::PartialBlocked {
                assert!(lines.iter().any(|l| l.contains("挪开失败")));
                assert!(home.legacy().exists(), "本次必须继续使用旧目录");
                assert!(!target.join("db").exists(), "不能落到空壳目标上");
            } else {
                // root 或有权限时 rename 会成功：此时必须已经真正迁移完，不能停在空壳
                assert_eq!(outcome, DataDirMigrate::Migrated);
                assert!(target.join("db").is_dir());
            }
        }
    }
}
