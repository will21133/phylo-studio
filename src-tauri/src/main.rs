// Phylo Studio 桌面外壳：启动本地服务、打开窗口、提供原生菜单。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{create_dir_all, File};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread::sleep;
use std::time::{Duration, Instant};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, Wry};


struct Server(Mutex<Option<Child>>);

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(5178)
}

/// Windows 会给出 `\\?\C:\...` 形式的路径，Node 不认识这种前缀，转成普通的 `C:\...`
fn plain_path(p: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = p.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest.to_string());
        }
    }
    p
}

fn start_server(app: &AppHandle) -> Result<(u16, Child), String> {
    let res: PathBuf = plain_path(
        app.path()
            .resource_dir()
            .map_err(|e| e.to_string())?
            .join("resources"),
    );
    let node = res.join(if cfg!(windows) { "node.exe" } else { "node" });
    let script = res.join("server").join("server.mjs");
    if !node.exists() || !script.exists() {
        return Err(format!("安装不完整，缺少文件：{}", res.display()));
    }
    let log_dir = app.path().app_log_dir().unwrap_or_else(|_| std::env::temp_dir());
    let _ = create_dir_all(&log_dir);
    let log = File::create(log_dir.join("server.log")).map_err(|e| e.to_string())?;
    let log2 = log.try_clone().map_err(|e| e.to_string())?;
    let port = free_port();
    let mut cmd = Command::new(&node);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：不弹出控制台窗口
    }
    let child = cmd
        .arg(&script)
        .current_dir(&res)
        .env("PHYLO_PORT", port.to_string())
        .env("PHYLO_DESKTOP", "1")
        .env("PHYLO_PARENT_PID", std::process::id().to_string())
        .env("PHYLO_APP_ROOT", &res)
        .env("PHYLO_ENGINES_DIR", res.join("engines"))
        .env("PHYLO_SELFTEST", std::env::var("PHYLO_SELFTEST").unwrap_or_default())
        .stdin(Stdio::null())
        .stdout(log)
        .stderr(log2)
        .spawn()
        .map_err(|e| format!("无法启动分析服务：{e}"))?;
    Ok((port, child))
}

fn wait_ready(port: u16, child: &mut Child) -> bool {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(20) {
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
            return true;
        }
        if let Ok(Some(_)) = child.try_wait() {
            return false;
        }
        sleep(Duration::from_millis(80));
    }
    false
}

fn item(app: &AppHandle, id: &str, text: &str, accel: Option<&str>) -> tauri::Result<MenuItem<Wry>> {
    MenuItem::with_id(app, id, text, true, accel)
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let sep = || PredefinedMenuItem::separator(app);
    #[cfg(target_os = "macos")]
    let app_menu = Submenu::with_items(
        app,
        "Phylo Studio",
        true,
        &[
            &item(app, "about", "关于 Phylo Studio", None)?,
            &sep()?,
            &item(app, "settings", "设置…", Some("CmdOrCtrl+,"))?,
            &item(app, "connectAI", "连接 AI（MCP）…", None)?,
            &sep()?,
            &PredefinedMenuItem::hide(app, Some("隐藏 Phylo Studio"))?,
            &PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?,
            &PredefinedMenuItem::show_all(app, Some("全部显示"))?,
            &sep()?,
            &PredefinedMenuItem::quit(app, Some("退出 Phylo Studio"))?,
        ],
    )?;
    let file = Submenu::with_items(
        app,
        "文件",
        true,
        &[
            &item(app, "newProject", "新建项目", Some("CmdOrCtrl+N"))?,
            &item(app, "openProject", "打开项目文件…", Some("CmdOrCtrl+O"))?,
            &item(app, "openExample", "打开示例项目", None)?,
            &item(app, "home", "开始页", Some("CmdOrCtrl+Shift+H"))?,
            &sep()?,
            &item(app, "import", "导入序列…", Some("CmdOrCtrl+I"))?,
            &item(app, "importTree", "导入树…", None)?,
            &sep()?,
            &item(app, "exportFigure", "导出图片…", Some("CmdOrCtrl+E"))?,
            &item(app, "exportNewick", "导出树（Newick）", None)?,
            &item(app, "exportAlignment", "导出比对（FASTA）", None)?,
            &item(app, "exportProject", "导出项目文件…", None)?,
            &sep()?,
            #[cfg(not(target_os = "macos"))]
            &item(app, "settings", "设置…", Some("CmdOrCtrl+,"))?,
            #[cfg(not(target_os = "macos"))]
            &sep()?,
            &PredefinedMenuItem::close_window(app, Some("关闭窗口"))?,
            #[cfg(not(target_os = "macos"))]
            &PredefinedMenuItem::quit(app, Some("退出"))?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "编辑",
        true,
        &[
            &item(app, "undo", "撤销", Some("CmdOrCtrl+Z"))?,
            &item(app, "redo", "重做", Some("CmdOrCtrl+Shift+Z"))?,
            &sep()?,
            &PredefinedMenuItem::cut(app, Some("剪切"))?,
            &PredefinedMenuItem::copy(app, Some("拷贝"))?,
            &PredefinedMenuItem::paste(app, Some("粘贴"))?,
            &PredefinedMenuItem::select_all(app, Some("全选"))?,
            &sep()?,
            &item(app, "find", "查找物种", Some("CmdOrCtrl+F"))?,
            &item(app, "deleteSelected", "删除所选序列", None)?,
        ],
    )?;
    let analysis = Submenu::with_items(
        app,
        "分析",
        true,
        &[
            &item(app, "align", "多序列比对…", Some("CmdOrCtrl+Shift+A"))?,
            &item(app, "trim", "修剪比对…", None)?,
            &sep()?,
            &item(app, "build", "建树…", Some("CmdOrCtrl+B"))?,
            &item(app, "viewDistances", "距离矩阵", None)?,
            &item(app, "viewCompare", "比较两棵树", None)?,
            &sep()?,
            &item(app, "viewMethods", "方法描述", Some("CmdOrCtrl+4"))?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "视图",
        true,
        &[
            &item(app, "viewSequences", "序列", Some("CmdOrCtrl+1"))?,
            &item(app, "viewAlignment", "比对", Some("CmdOrCtrl+2"))?,
            &item(app, "viewTree", "树", Some("CmdOrCtrl+3"))?,
            &item(app, "viewHistory", "操作记录", None)?,
            &sep()?,
            &item(app, "layoutRect", "矩形布局", None)?,
            &item(app, "layoutCircular", "圆形布局", None)?,
            &sep()?,
            &item(app, "fit", "适合窗口", Some("CmdOrCtrl+0"))?,
            &item(app, "zoomIn", "放大", Some("CmdOrCtrl+="))?,
            &item(app, "zoomOut", "缩小", Some("CmdOrCtrl+-"))?,
            &sep()?,
            &item(app, "toggleSidebar", "显示/隐藏项目栏", Some("CmdOrCtrl+\\"))?,
            &item(app, "toggleInspector", "显示/隐藏属性面板", None)?,
            #[cfg(target_os = "macos")]
            &sep()?,
            #[cfg(target_os = "macos")]
            &PredefinedMenuItem::fullscreen(app, Some("进入全屏"))?,
        ],
    )?;
    #[cfg(target_os = "macos")]
    let window = Submenu::with_items(
        app,
        "窗口",
        true,
        &[&PredefinedMenuItem::minimize(app, Some("最小化"))?, &PredefinedMenuItem::maximize(app, Some("缩放"))?],
    )?;
    let help = Submenu::with_items(
        app,
        "帮助",
        true,
        &[
            &item(app, "help", "使用说明", None)?,
            #[cfg(not(target_os = "macos"))]
            &item(app, "connectAI", "连接 AI（MCP）…", None)?,
            #[cfg(not(target_os = "macos"))]
            &item(app, "about", "关于 Phylo Studio", None)?,
        ],
    )?;
    #[cfg(target_os = "macos")]
    return Menu::with_items(app, &[&app_menu, &file, &edit, &analysis, &view, &window, &help]);
    #[cfg(not(target_os = "macos"))]
    return Menu::with_items(app, &[&file, &edit, &analysis, &view, &help]);
}

fn main() {
    let app = tauri::Builder::default()
        .menu(|app| build_menu(app))
        .on_menu_event(|app, event| {
            let id = event.id().as_ref().to_string();
            if id.chars().all(|c| c.is_ascii_alphanumeric()) {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.eval(&format!("window.__phylo && window.__phylo.command('{id}')"));
                }
            }
        })
        .setup(|app| {
            app.manage(Server(Mutex::new(None)));
            // 自检模式：窗口不显示，界面自己跑一遍流程并把结果写进日志，完成后自动退出
            let selftest = std::env::var("PHYLO_SELFTEST").map(|v| v == "1").unwrap_or(false);
            // 先打开窗口显示“正在启动”，后台线程等服务就绪后再跳转，避免启动时界面卡住
            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Phylo Studio")
                .inner_size(1320.0, 860.0)
                .min_inner_size(960.0, 600.0)
                .disable_drag_drop_handler()
                .visible(!selftest)
                .build()?;
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let fail = |msg: &str| {
                    let js = format!("window.__phyloError && window.__phyloError({:?})", msg);
                    let _ = win.eval(&js);
                };
                match start_server(&handle) {
                    Ok((port, mut child)) => {
                        let ready = wait_ready(port, &mut child);
                        if let Some(state) = handle.try_state::<Server>() {
                            if let Ok(mut g) = state.0.lock() {
                                *g = Some(child);
                            }
                        }
                        if !ready {
                            fail("分析服务没有正常启动。");
                            return;
                        }
                        let query = if selftest { "?selftest=1" } else { "" };
                        if selftest {
                            let h = handle.clone();
                            std::thread::spawn(move || {
                                sleep(Duration::from_secs(180));
                                h.exit(0);
                            });
                        }
                        match format!("http://127.0.0.1:{port}/{query}").parse() {
                            Ok(url) => {
                                if win.navigate(url).is_err() {
                                    fail("无法打开界面。");
                                }
                            }
                            Err(_) => fail("无法打开界面。"),
                        }
                    }
                    Err(e) => fail(&e),
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("无法创建应用");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app.try_state::<Server>() {
                if let Ok(mut guard) = state.0.lock() {
                    if let Some(mut child) = guard.take() {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                }
            }
        }
    });
}
