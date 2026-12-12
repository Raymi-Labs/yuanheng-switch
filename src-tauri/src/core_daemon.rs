use crate::app_store;
use crate::config::get_app_config_dir;
use crate::database::Database;
use crate::proxy::providers::codex_oauth_auth::CodexOAuthManager;
use crate::proxy::providers::copilot_auth::CopilotAuthManager;
use crate::proxy::providers::xai_oauth_auth::XaiOAuthManager;
use crate::proxy::server::ProxyServer;
use crate::proxy::{ProxyConfig, ProxyServerInfo, ProxyStatus};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, RwLock};

#[cfg(target_os = "macos")]
mod detached;
mod info_probe;
mod recovery;

pub const CORE_PROTOCOL_VERSION: u32 = 2;
const CORE_EXECUTABLE_NAME: &str = if cfg!(windows) {
    "yuanheng-core.exe"
} else {
    "yuanheng-core"
};
const CORE_ADMIN_TOKEN_FILE: &str = "admin.token";
const CORE_RUNTIME_FILE: &str = "runtime.json";
const CORE_START_TIMEOUT: Duration = Duration::from_secs(12);
const CORE_REQUEST_TIMEOUT: Duration = Duration::from_secs(3);
const CORE_ADMIN_PREFIX: &str = "/__yuanheng/core";

#[derive(Debug)]
pub(crate) enum CoreCommand {
    Reload {
        reply: oneshot::Sender<Result<(), String>>,
    },
    Shutdown {
        reply: oneshot::Sender<Result<(), String>>,
    },
    ResetCircuitBreaker {
        provider_id: String,
        app_type: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
}

#[derive(Clone)]
pub(crate) struct CoreControl {
    pub token: Arc<str>,
    pub command_tx: mpsc::UnboundedSender<CoreCommand>,
    pub binary_id: Arc<str>,
    pub config_dir: Arc<PathBuf>,
    pub routes: Arc<crate::route_selection::Selector>,
}

#[derive(Clone)]
pub(crate) struct ProxyAuthManagers {
    pub copilot: Arc<RwLock<CopilotAuthManager>>,
    pub codex: Arc<RwLock<CodexOAuthManager>>,
    pub xai: Arc<RwLock<XaiOAuthManager>>,
}

impl ProxyAuthManagers {
    fn new(config_dir: &Path) -> Self {
        Self {
            copilot: Arc::new(RwLock::new(CopilotAuthManager::new(
                config_dir.to_path_buf(),
            ))),
            codex: Arc::new(RwLock::new(CodexOAuthManager::new(
                config_dir.to_path_buf(),
            ))),
            xai: Arc::new(RwLock::new(XaiOAuthManager::new(config_dir.to_path_buf()))),
        }
    }

    async fn reload_from_disk(&self) {
        if let Err(error) = self.copilot.read().await.reload_from_disk() {
            log::warn!("[Core] 重新加载 Copilot 认证数据失败: {error}");
        }
        if let Err(error) = self.codex.read().await.reload_from_disk() {
            log::warn!("[Core] 重新加载 Codex OAuth 数据失败: {error}");
        }
        if let Err(error) = self.xai.read().await.reload_from_disk() {
            log::warn!("[Core] 重新加载 xAI OAuth 数据失败: {error}");
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreInfo {
    pub protocol_version: u32,
    pub version: String,
    pub build_profile: String,
    pub pid: u32,
    pub binary_id: String,
    pub config_dir: String,
    pub status: ProxyStatus,
    /// Optional for older Core binaries; absence must not mean a healthy probe.
    #[serde(default)]
    pub(crate) request_diagnostics: Option<crate::core_diagnostics::Snapshot>,
    /// Public references only; credentials never appear in status or on disk.
    #[serde(default)]
    pub(crate) imagegen_credential_refs: std::collections::BTreeMap<String, String>,
}

impl CoreInfo {
    pub(crate) async fn from_control(control: &CoreControl, status: ProxyStatus) -> Self {
        Self {
            protocol_version: CORE_PROTOCOL_VERSION,
            version: env!("CARGO_PKG_VERSION").to_string(),
            build_profile: if cfg!(debug_assertions) {
                "debug".to_string()
            } else {
                "release".to_string()
            },
            pid: std::process::id(),
            binary_id: control.binary_id.to_string(),
            config_dir: control.config_dir.display().to_string(),
            status,
            request_diagnostics: crate::core_diagnostics::snapshot(),
            imagegen_credential_refs: crate::imagegen_core::refs(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CoreRuntimeRecord {
    pid: u32,
    // PID alone is not an identity across Windows restarts.
    #[cfg(windows)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    process_birth: Option<u64>,
    address: String,
    port: u16,
    binary_id: String,
    updated_at: String,
    #[cfg(target_os = "macos")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    detached_identity: Option<detached::Identity>,
}

pub struct CoreSupervisor {
    config_dir: PathBuf,
}

impl CoreSupervisor {
    pub fn new(config_dir: PathBuf) -> Self {
        Self { config_dir }
    }

    pub async fn status(&self, db: &Database) -> Result<CoreInfo, String> {
        let token = read_admin_token(&self.config_dir)?;
        let config = db
            .get_proxy_config()
            .await
            .map_err(|error| format!("读取代理配置失败: {error}"))?;
        self.query_info(&token, &config).await
    }

    pub async fn ensure_running(&self, db: &Database) -> Result<CoreInfo, String> {
        let source = resolve_bundled_core_path()?;
        self.ensure_running_from(db, &source).await
    }

    pub async fn ensure_running_from(
        &self,
        db: &Database,
        source: &Path,
    ) -> Result<CoreInfo, String> {
        self.start_if_needed(db, source, true).await
    }

    pub(crate) async fn recover_if_stopped(&self, db: &Database) -> Result<CoreInfo, String> {
        self.start_if_needed(db, &resolve_bundled_core_path()?, false)
            .await
    }

    async fn start_if_needed(
        &self,
        db: &Database,
        source: &Path,
        allow_upgrade: bool,
    ) -> Result<CoreInfo, String> {
        static START_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
        let _guard = START_LOCK
            .get_or_init(|| tokio::sync::Mutex::new(()))
            .lock()
            .await;
        let token = ensure_admin_token(&self.config_dir)?;
        let config = db
            .get_proxy_config()
            .await
            .map_err(|error| format!("读取代理配置失败: {error}"))?;

        // A live Core may briefly be unreachable during Windows startup. Only
        // the read-only info request is retried, before any lifecycle mutation.
        let probe = info_probe::query(&self.config_dir, &token, &config, true).await;
        if let Ok(info) = probe {
            if !allow_upgrade {
                return Ok(info);
            }
            let installed = install_versioned_core(&self.config_dir, source)?;
            if info.protocol_version != CORE_PROTOCOL_VERSION {
                if info.status.active_connections > 0 {
                    log::info!(
                        "[Core] 协议版本需要升级，但仍有 {} 个活跃连接，本次延后升级",
                        info.status.active_connections
                    );
                    return Ok(info);
                }
                return self
                    .upgrade_idle_core(&token, &config, &installed, &info)
                    .await;
            }

            // 开发版只复用现有稳定 Core，绝不因为 GUI 重建而替换或重启它。
            if cfg!(debug_assertions) || info.binary_id == installed.id {
                return Ok(info);
            }

            // 发布版只在没有进行中的请求时无感切换，活跃 SSE 会话保持在旧 Core。
            if info.status.active_connections == 0 {
                return self
                    .upgrade_idle_core(&token, &config, &installed, &info)
                    .await;
            }

            log::info!(
                "[Core] 检测到新版本，但仍有 {} 个活跃连接，本次延后升级",
                info.status.active_connections
            );
            return Ok(info);
        }

        let probe_error = probe.unwrap_err();
        if let Err(reason) = recovery::require_stopped(&self.config_dir, &config).await {
            // A slow service can become ready during the independent process/port checks.
            // Never restart, change ports or infer ownership just from an HTTP response.
            if (reason.contains("state=alive") || reason.contains("state=unknown"))
                && !probe_error.contains("stage=http")
                && !probe_error.contains("stage=decode")
                && (probe_error.contains("kind=connect") || probe_error.contains("kind=timeout"))
            {
                if let Ok(info) = self.query_info(&token, &config).await {
                    if self.verified_runtime(&info) {
                        return Ok(info);
                    }
                }
            }
            let code = recovery::failure_code(&probe_error, &reason);
            return Err(format!(
                "[{code}] {probe_error}；保留现有 Core，暂不恢复：{reason}"
            ));
        }
        log::warn!("[Core] 状态探测失败，确认进程与端口均已退出后恢复：{probe_error}");
        let installed = install_versioned_core(&self.config_dir, source)?;
        activate_core_version(&self.config_dir, &installed.path)?;
        let pid = self.install_and_start_service(&config).await?;
        self.wait_until_ready(&token, &config, Some(&installed.id), pid)
            .await
    }

    async fn upgrade_idle_core(
        &self,
        token: &str,
        config: &ProxyConfig,
        installed: &InstalledCore,
        previous: &CoreInfo,
    ) -> Result<CoreInfo, String> {
        // 保存可回退的旧二进制。版本目录不变，失败时不会丢失旧版本。
        let old = install_versioned_core(&self.config_dir, &current_core_path(&self.config_dir))?;
        #[cfg(not(target_os = "macos"))]
        {
            self.request_shutdown(token, config).await?;
            let deadline = tokio::time::Instant::now() + CORE_START_TIMEOUT;
            while read_runtime_record(&self.config_dir)
                .ok()
                .is_some_and(|record| record.pid == previous.pid)
            {
                if tokio::time::Instant::now() >= deadline {
                    return Err("旧 Core 尚未安全退出，未覆盖正在使用的文件".to_string());
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
        #[cfg(target_os = "macos")]
        let was_detached = read_runtime_record(&self.config_dir)
            .is_ok_and(|r| r.pid == previous.pid && r.detached_identity.is_some());

        let upgrade = async {
            // Windows 进程已停止，但系统可能仍短暂持有映像句柄；只重试共享冲突。
            let deadline = tokio::time::Instant::now() + CORE_START_TIMEOUT;
            loop {
                match activate_core_version(&self.config_dir, &installed.path) {
                    Ok(()) => break,
                    Err(error)
                        if cfg!(windows)
                            && (error.contains("os error 32") || error.contains("os error 5"))
                            && tokio::time::Instant::now() < deadline =>
                    {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    Err(error) => return Err(error),
                }
            }
            #[cfg(target_os = "macos")]
            let pid = {
                self.request_shutdown(token, config).await?;
                if was_detached {
                    detached::wait_for_exit(previous.pid).await?;
                    recovery::require_stopped(&self.config_dir, config).await?;
                    self.install_and_start_service(config).await?
                } else {
                    // A registered KeepAlive job starts the newly activated version.
                    None
                }
            };
            #[cfg(not(target_os = "macos"))]
            let pid = self.install_and_start_service(config).await?;
            self.wait_until_ready(token, config, Some(&installed.id), pid)
                .await
        }
        .await;
        match upgrade {
            Ok(info) => Ok(info),
            Err(error) => {
                // 启动已经发生时不能覆盖可能仍运行的新进程。
                let probe_error = match self.query_info(token, config).await {
                    Ok(_) => {
                        return Err(format!("Core 升级核验失败，保留正在运行的核心：{error}"));
                    }
                    Err(probe_error) => probe_error,
                };
                recovery::require_stopped(&self.config_dir, config)
                    .await
                    .map_err(|reason| {
                        format!(
                            "Core 升级核验失败，未覆盖现有核心：{error}；{probe_error}；{reason}"
                        )
                    })?;
                activate_core_version(&self.config_dir, &old.path)?;
                let pid = self.install_and_start_service(config).await?;
                self.wait_until_ready(token, config, Some(&old.id), pid)
                    .await
                    .map_err(|rollback| format!("{error}；旧 Core 恢复失败：{rollback}"))?;
                Err(format!("Core 升级失败，已恢复旧版本：{error}"))
            }
        }
    }

    pub async fn reload(&self, db: &Database) -> Result<(), String> {
        let token = read_admin_token(&self.config_dir)?;
        let config = db
            .get_proxy_config()
            .await
            .map_err(|error| format!("读取代理配置失败: {error}"))?;
        self.post_admin(&token, &config, "reload").await
    }

    pub(crate) async fn sync_imagegen_credentials(
        &self,
        db: &Database,
        entries: &[crate::imagegen_core::CredentialEntry],
    ) -> Result<(), String> {
        let expected: std::collections::BTreeMap<_, _> = entries
            .iter()
            .map(|entry| (entry.surface.clone(), entry.connection_ref.clone()))
            .collect();
        if crate::commands::imagegen_credential_refs(db)? != expected {
            return Err("图像连接已变化，请重新同步".into());
        }
        let token =
            read_admin_token(&self.config_dir).map_err(|_| "图像凭据同步需要运行中的 Core")?;
        let config = db
            .get_proxy_config()
            .await
            .map_err(|_| "无法读取 Core 连接配置")?;
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_millis(800))
            .timeout(CORE_REQUEST_TIMEOUT)
            .build()
            .map_err(|_| "无法创建图像凭据同步连接")?;
        let snapshot = crate::imagegen_core::CredentialSnapshot {
            entries: entries.to_vec(),
        };
        let body = serde_json::to_vec(&snapshot).map_err(|_| "无法编码图像凭据同步请求")?;
        if body.len() > crate::imagegen_core::MAX_BODY {
            return Err("图像凭据同步请求过大".into());
        }
        for (address, port) in candidate_ports(&self.config_dir, &config) {
            let Some(origin) = imagegen_loopback_origin(&address, port) else {
                continue;
            };
            // A read-only probe may try another candidate. Once a credential
            // POST is attempted, never replay it at a different address.
            let response = match client
                .get(format!("{origin}{CORE_ADMIN_PREFIX}/info"))
                .bearer_auth(&token)
                .send()
                .await
            {
                Ok(response) if response.status().is_success() => response,
                _ => continue,
            };
            let info: CoreInfo = match response.json().await {
                Ok(info) => info,
                Err(_) => continue,
            };
            if info.protocol_version != CORE_PROTOCOL_VERSION {
                return Err("请更新 YuanHeng Core 后同步图像连接".into());
            }
            if crate::commands::imagegen_credential_refs(db)? != expected {
                return Err("图像连接已变化，请重新同步".into());
            }
            let response = client
                .post(format!("{origin}{CORE_ADMIN_PREFIX}/imagegen/credentials"))
                .bearer_auth(&token)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body)
                .send()
                .await
                .map_err(|_| "图像凭据同步未确认，请重新检查图像能力")?;
            return match response.status() {
                reqwest::StatusCode::OK => Ok(()),
                reqwest::StatusCode::NOT_FOUND => Err("请更新 YuanHeng Core 后同步图像连接".into()),
                reqwest::StatusCode::CONFLICT => Err("图像连接已变化，请重新同步".into()),
                _ => Err("Core 未接受图像凭据，请重新检查图像能力".into()),
            };
        }
        Err("无法通过本机回环连接同步图像凭据，请打开元衡后重试".into())
    }

    pub async fn reset_circuit_breaker(
        &self,
        db: &Database,
        provider_id: &str,
        app_type: &str,
    ) -> Result<(), String> {
        let token = read_admin_token(&self.config_dir)?;
        let config = db
            .get_proxy_config()
            .await
            .map_err(|error| format!("读取代理配置失败: {error}"))?;
        self.post_admin_json(
            &token,
            &config,
            "reset-circuit-breaker",
            serde_json::json!({
                "providerId": provider_id,
                "appType": app_type,
            }),
        )
        .await
    }

    #[cfg(target_os = "macos")]
    pub(crate) async fn launch_accio(&self, db: &Database, path: PathBuf) -> Result<(), String> {
        // Never upgrade a Core out from under an already-open Accio session.
        crate::accio_work::installation::require_not_running().await?;
        let source = resolve_bundled_core_path()?;
        self.launch_accio_from(db, path, &source, !cfg!(debug_assertions))
            .await
    }

    #[cfg(target_os = "macos")]
    async fn launch_accio_from(
        &self,
        db: &Database,
        path: PathBuf,
        source: &Path,
        require_bundled: bool,
    ) -> Result<(), String> {
        // Reuse guarded upgrade/recovery. A busy Core may be returned unchanged.
        let info = self.ensure_running_from(db, source).await?;
        if !info.status.running || info.status.port == 0 {
            return Err("元衡 Core 尚未就绪".into());
        }
        if info.protocol_version != CORE_PROTOCOL_VERSION
            || (require_bundled && info.binary_id != hash_file(source)?)
        {
            return Err(
                "Core 更新尚未完成，请等待正在进行的请求结束后再启动 Accio；未启动旧版本".into(),
            );
        }
        // Starting/upgrading Core rotates the capability. Read its revision only
        // after readiness, and never retry the launch mutation on failure.
        let profile = crate::accio_work::load(db)?.ok_or("请先配置 Accio")?;
        let request = crate::accio_work::LaunchRequest {
            path,
            revision: profile.revision()?,
        };
        request.validate()?;
        let token = read_admin_token(&self.config_dir)?;
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(70))
            .build()
            .map_err(|_| "无法连接本机 Core")?;
        let url = format!(
            "{}{CORE_ADMIN_PREFIX}/accio/launch",
            proxy_origin(&info.status.address, info.status.port)
        );
        let response = client
            .post(url)
            .bearer_auth(token)
            .json(&request)
            .send()
            .await
            .map_err(|_| "Accio 启动结果未确认，请先检查是否已打开；未自动重试")?;
        if response.status().is_success() {
            return Ok(());
        }
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Err("当前 Core 尚不支持受控启动 Accio，请更新或重启元衡".into());
        }
        let value: serde_json::Value = response.json().await.unwrap_or_default();
        Err(value["error"]
            .as_str()
            .unwrap_or("Accio 启动未完成，请检查本机状态")
            .to_string())
    }

    pub(crate) async fn route_request(
        &self,
        db: &Database,
        action: &str,
        body: Option<serde_json::Value>,
    ) -> Result<crate::route_selection::Status, String> {
        let token =
            read_admin_token(&self.config_dir).map_err(|_| "core_unavailable".to_string())?;
        let config = db
            .get_proxy_config()
            .await
            .map_err(|_| "core_unavailable".to_string())?;
        let client = admin_client()?;
        for (address, port) in candidate_ports(&self.config_dir, &config) {
            let url = format!(
                "{}{CORE_ADMIN_PREFIX}/routes{action}",
                proxy_origin(&address, port)
            );
            let request = match &body {
                Some(value) => client.post(url).json(value),
                None => client.get(url),
            };
            // Mutations are not retried after any response: an acknowledgement may be lost.
            match request.bearer_auth(&token).send().await {
                Ok(response) if response.status().is_success() => {
                    return response
                        .json()
                        .await
                        .map_err(|_| "invalid_core_response".into())
                }
                Ok(response) => {
                    if response.status() == reqwest::StatusCode::NOT_FOUND {
                        return Err("core_update_required".into());
                    }
                    let value: serde_json::Value = response.json().await.unwrap_or_default();
                    return Err(value["error"]
                        .as_str()
                        .unwrap_or("route_request_failed")
                        .to_string());
                }
                Err(_) if body.is_some() => return Err("core_unavailable".into()),
                Err(_) => continue,
            }
        }
        Err("core_unavailable".into())
    }

    pub async fn restart(&self, db: &Database) -> Result<CoreInfo, String> {
        let info = self.status(db).await.ok();
        if cfg!(debug_assertions)
            && info
                .as_ref()
                .is_some_and(|current| current.build_profile == "release")
        {
            return Err("开发版不能重启正式版 YuanHeng Core".to_string());
        }

        let token = read_admin_token(&self.config_dir)?;
        let config = db
            .get_proxy_config()
            .await
            .map_err(|error| format!("读取代理配置失败: {error}"))?;
        let pid = self.restart_service(&config).await?;
        self.wait_until_ready(&token, &config, None, pid).await
    }

    pub async fn stop(&self, db: &Database, force: bool) -> Result<(), String> {
        if !force {
            if let Ok(info) = self.status(db).await {
                if cfg!(debug_assertions) && info.build_profile == "release" {
                    return Err("开发版不能停止正式版 YuanHeng Core".to_string());
                }
            }
        }
        #[cfg(target_os = "macos")]
        {
            stop_platform_service(&self.config_dir).await
        }
        #[cfg(not(target_os = "macos"))]
        {
            stop_platform_service(&self.config_dir)
        }
    }

    async fn request_shutdown(&self, token: &str, config: &ProxyConfig) -> Result<(), String> {
        self.post_admin(token, config, "shutdown").await
    }

    async fn query_info(&self, token: &str, config: &ProxyConfig) -> Result<CoreInfo, String> {
        info_probe::query(&self.config_dir, token, config, false).await
    }

    async fn post_admin(
        &self,
        token: &str,
        config: &ProxyConfig,
        action: &str,
    ) -> Result<(), String> {
        let client = admin_client()?;
        let mut last_error = String::new();
        for (address, port) in candidate_ports(&self.config_dir, config) {
            let url = format!(
                "{}{CORE_ADMIN_PREFIX}/{action}",
                proxy_origin(&address, port)
            );
            match client.post(url).bearer_auth(token).send().await {
                Ok(response) if response.status().is_success() => return Ok(()),
                Ok(response) => {
                    last_error = format!("Core 管理接口返回 {}", response.status());
                }
                Err(error) => last_error = error.to_string(),
            }
        }
        Err(format!("调用 Core {action} 失败: {last_error}"))
    }

    async fn post_admin_json(
        &self,
        token: &str,
        config: &ProxyConfig,
        action: &str,
        body: serde_json::Value,
    ) -> Result<(), String> {
        let client = admin_client()?;
        let mut last_error = String::new();
        for (address, port) in candidate_ports(&self.config_dir, config) {
            let url = format!(
                "{}{CORE_ADMIN_PREFIX}/{action}",
                proxy_origin(&address, port)
            );
            match client.post(url).bearer_auth(token).json(&body).send().await {
                Ok(response) if response.status().is_success() => return Ok(()),
                Ok(response) => {
                    last_error = format!("Core 管理接口返回 {}", response.status());
                }
                Err(error) => last_error = error.to_string(),
            }
        }
        Err(format!("调用 Core {action} 失败: {last_error}"))
    }

    async fn wait_until_ready(
        &self,
        token: &str,
        config: &ProxyConfig,
        expected_binary_id: Option<&str>,
        detached_pid: Option<u32>,
    ) -> Result<CoreInfo, String> {
        let deadline = tokio::time::Instant::now() + CORE_START_TIMEOUT;
        let mut last_error = String::new();
        while tokio::time::Instant::now() < deadline {
            match self.query_info(token, config).await {
                Ok(info) if detached_pid.is_some_and(|pid| !self.detached_ready(&info, pid)) => {
                    last_error = "独立 Core 的运行记录、PID 或监听端口尚未匹配".into();
                }
                Ok(info)
                    if expected_binary_id.is_none_or(|expected| info.binary_id == expected) =>
                {
                    return Ok(info);
                }
                Ok(info) => {
                    last_error = format!(
                        "仍在运行旧 Core（当前 {}，期望 {}）",
                        info.binary_id,
                        expected_binary_id.unwrap_or_default()
                    );
                }
                Err(error) => last_error = error,
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        Err(format!("等待 YuanHeng Core 启动超时: {last_error}"))
    }

    pub(crate) fn verified_runtime(&self, info: &CoreInfo) -> bool {
        info.pid != 0
            && info.protocol_version == CORE_PROTOCOL_VERSION
            && self.detached_ready(info, info.pid)
    }

    fn detached_ready(&self, info: &CoreInfo, pid: u32) -> bool {
        info.pid == pid
            && info.status.running
            && info.status.port != 0
            && Path::new(&info.config_dir) == self.config_dir
            && read_runtime_record(&self.config_dir).is_ok_and(|r| {
                r.pid == pid
                    && r.port == info.status.port
                    && r.address == info.status.address
                    && r.binary_id == info.binary_id
            })
    }

    async fn install_and_start_service(
        &self,
        _config: &ProxyConfig,
    ) -> Result<Option<u32>, String> {
        #[cfg(target_os = "macos")]
        {
            start_or_restart_macos(&self.config_dir, _config, false).await
        }
        #[cfg(not(target_os = "macos"))]
        {
            start_platform_service(&self.config_dir).map(|_| None)
        }
    }

    async fn restart_service(&self, _config: &ProxyConfig) -> Result<Option<u32>, String> {
        #[cfg(target_os = "macos")]
        {
            start_or_restart_macos(&self.config_dir, _config, true).await
        }
        #[cfg(not(target_os = "macos"))]
        {
            restart_platform_service(&self.config_dir).map(|_| None)
        }
    }
}

struct InstalledCore {
    id: String,
    path: PathBuf,
}

pub fn run_core_cli() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let command = args.next().unwrap_or_else(|| "status".to_string());
    let mut config_dir = None;

    while let Some(arg) = args.next() {
        if arg == "--config-dir" {
            let value = args
                .next()
                .ok_or_else(|| "--config-dir 缺少路径".to_string())?;
            config_dir = Some(PathBuf::from(value));
        }
    }

    let config_dir = config_dir.unwrap_or_else(get_app_config_dir);
    app_store::set_app_config_dir_override_for_process(Some(config_dir.clone()));

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| format!("创建 Core runtime 失败: {error}"))?;

    let result = runtime.block_on(async move {
        match command.as_str() {
            "run" => run_core(config_dir).await,
            "start" | "recover" => {
                let db = Database::init().map_err(|error| error.to_string())?;
                let supervisor = CoreSupervisor::new(config_dir);
                let source = std::env::current_exe()
                    .map_err(|error| format!("获取 Core 可执行文件失败: {error}"))?;
                let info = supervisor.ensure_running_from(&db, &source).await?;
                println!(
                    "running pid={} {}:{} version={} protocol={}",
                    info.pid,
                    info.status.address,
                    info.status.port,
                    info.version,
                    info.protocol_version
                );
                Ok(())
            }
            "stop" => {
                let db = Database::init().map_err(|error| error.to_string())?;
                CoreSupervisor::new(config_dir).stop(&db, true).await?;
                println!("stopped");
                Ok(())
            }
            "reload" => {
                let db = Database::init().map_err(|error| error.to_string())?;
                CoreSupervisor::new(config_dir).reload(&db).await?;
                println!("reloaded");
                Ok(())
            }
            "status" => {
                let db = Database::init().map_err(|error| error.to_string())?;
                let info = CoreSupervisor::new(config_dir).status(&db).await?;
                println!(
                    "running pid={} {}:{} version={} protocol={} active={}",
                    info.pid,
                    info.status.address,
                    info.status.port,
                    info.version,
                    info.protocol_version,
                    info.status.active_connections
                );
                Ok(())
            }
            other => Err(format!(
                "未知命令 {other}，可用命令: run/start/status/reload/stop/recover"
            )),
        }
    });
    runtime.block_on(crate::core_diagnostics::shutdown());
    result
}

async fn run_core(config_dir: PathBuf) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let _accio_instance_lock = if crate::accio_work::EXPERIMENTAL_ENABLED {
        Some(lock_accio_core_instance(&config_dir)?)
    } else {
        None
    };
    init_core_logger();
    crate::core_diagnostics::init(&config_dir);
    app_store::set_app_config_dir_override_for_process(Some(config_dir.clone()));
    crate::settings::reload_settings().map_err(|error| error.to_string())?;

    let db = Arc::new(Database::init().map_err(|error| error.to_string())?);
    let proxy_url = db.get_global_proxy_url().ok().flatten();
    crate::proxy::http_client::init(proxy_url.as_deref())?;

    let config = db
        .get_proxy_config()
        .await
        .map_err(|error| format!("读取代理配置失败: {error}"))?;
    let token = ensure_admin_token(&config_dir)?;
    let binary_id = hash_file(
        &std::env::current_exe().map_err(|error| format!("获取当前 Core 路径失败: {error}"))?,
    )?;
    let auth_managers = ProxyAuthManagers::new(&config_dir);
    let (command_tx, mut command_rx) = mpsc::unbounded_channel();
    let control = CoreControl {
        token: Arc::from(token),
        command_tx,
        binary_id: Arc::from(binary_id.clone()),
        config_dir: Arc::new(config_dir.clone()),
        routes: crate::route_selection::Selector::new(db.clone()),
    };

    let routes = control.routes.clone();
    let server =
        ProxyServer::new_headless(config.clone(), db.clone(), control, auth_managers.clone());
    let info = server
        .start()
        .await
        .map_err(|error| format!("启动代理服务器失败: {error}"))?;
    persist_ephemeral_port(&db, &config, info.port).await?;
    write_runtime_record(&config_dir, &info, &binary_id)?;

    log::info!(
        "[Core] YuanHeng Core 已启动，pid={}，监听 {}:{}",
        std::process::id(),
        info.address,
        info.port
    );

    let mut reload_interval = tokio::time::interval(Duration::from_secs(1));
    reload_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let terminate_signal = wait_for_terminate_signal();
    tokio::pin!(terminate_signal);

    loop {
        tokio::select! {
            _ = reload_interval.tick() => {
                routes.tick();
                server.reap_accio();
                if let Err(error) = reload_core_state(&server, &db, &auth_managers).await {
                    log::warn!("[Core] 周期热加载失败: {error}");
                }
            }
            Some(command) = command_rx.recv() => {
                match command {
                    CoreCommand::Reload { reply } => {
                        let result = reload_core_state(&server, &db, &auth_managers).await;
                        let _ = reply.send(result);
                    }
                    CoreCommand::Shutdown { reply } => {
                        if server.get_status().await.active_connections > 0 {
                            let _ = reply.send(Err("仍有活跃请求，暂不停止 Core".to_string()));
                            continue;
                        }
                        let _ = reply.send(Ok(()));
                        tokio::time::sleep(Duration::from_millis(120)).await;
                        break;
                    }
                    CoreCommand::ResetCircuitBreaker {
                        provider_id,
                        app_type,
                        reply,
                    } => {
                        server
                            .reset_provider_circuit_breaker(&provider_id, &app_type)
                            .await;
                        let _ = reply.send(Ok(()));
                    }
                }
            }
            result = tokio::signal::ctrl_c() => {
                if let Err(error) = result {
                    log::warn!("[Core] 监听 Ctrl+C 失败: {error}");
                }
                break;
            }
            result = &mut terminate_signal => {
                if let Err(error) = result {
                    log::warn!("[Core] 监听 SIGTERM 失败: {error}");
                } else {
                    log::info!("[Core] 收到 SIGTERM，准备优雅退出");
                }
                break;
            }
        }
    }

    let _ = server.stop().await;
    remove_runtime_record_if_owned(&config_dir, std::process::id());
    log::info!("[Core] YuanHeng Core 已停止");
    Ok(())
}

#[cfg(target_os = "macos")]
fn lock_accio_core_instance(config_dir: &Path) -> Result<fs::File, String> {
    use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};
    let directory = config_dir.join("core");
    fs::create_dir_all(&directory).map_err(|_| "无法准备 Accio Core 运行锁")?;
    // Never remove the lock file: unlinking a locked inode could allow another
    // process to lock a replacement file. The OS releases it even on SIGKILL.
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(directory.join("accio-runtime.lock"))
        .map_err(|_| "无法读取 Accio Core 运行锁")?;
    // SAFETY: the descriptor is owned by `file` and remains open for this call.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err("此配置目录已有 Accio Core 运行，未修改现有连接".into());
    }
    Ok(file)
}

#[cfg(unix)]
async fn wait_for_terminate_signal() -> Result<(), String> {
    let mut signal = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|error| error.to_string())?;
    let _ = signal.recv().await;
    Ok(())
}

#[cfg(not(unix))]
async fn wait_for_terminate_signal() -> Result<(), String> {
    std::future::pending().await
}

async fn reload_core_state(
    server: &ProxyServer,
    db: &Arc<Database>,
    auth_managers: &ProxyAuthManagers,
) -> Result<(), String> {
    crate::settings::reload_settings().map_err(|error| error.to_string())?;
    auth_managers.reload_from_disk().await;

    let proxy_url = db.get_global_proxy_url().ok().flatten();
    crate::proxy::http_client::apply_proxy(proxy_url.as_deref())?;

    let config = db
        .get_proxy_config()
        .await
        .map_err(|error| format!("读取代理配置失败: {error}"))?;
    let status = server.get_status().await;
    if config.listen_address != status.address
        || (config.listen_port != 0 && config.listen_port != status.port)
    {
        log::warn!(
            "[Core] 监听地址已从 {}:{} 改为 {}:{}，需要由 Desktop 重启 Core 后生效",
            status.address,
            status.port,
            config.listen_address,
            config.listen_port
        );
    } else {
        server.apply_runtime_config(&config).await;
    }

    let mut targets = Vec::new();
    for app_type in [
        crate::app_config::AppType::Claude,
        crate::app_config::AppType::Codex,
        crate::app_config::AppType::Gemini,
        crate::app_config::AppType::GrokBuild,
    ] {
        let app_type_str = app_type.as_str();
        let enabled = db
            .get_proxy_config_for_app(app_type_str)
            .await
            .map(|config| config.enabled)
            .unwrap_or(false);
        if !enabled {
            continue;
        }

        let Some(provider_id) =
            crate::settings::get_effective_current_provider(db.as_ref(), &app_type)
                .map_err(|error| format!("读取 {app_type_str} 当前供应商失败: {error}"))?
        else {
            continue;
        };
        if let Some(provider) = db
            .get_provider_by_id(&provider_id, app_type_str)
            .map_err(|error| format!("读取 {app_type_str} 供应商失败: {error}"))?
        {
            targets.push((app_type_str.to_string(), provider.id, provider.name));
        }
    }
    server.replace_active_targets(targets).await;
    Ok(())
}

async fn persist_ephemeral_port(
    db: &Arc<Database>,
    config: &ProxyConfig,
    actual_port: u16,
) -> Result<(), String> {
    if config.listen_port != 0 {
        return Ok(());
    }
    let mut resolved = config.clone();
    resolved.listen_port = actual_port;
    db.update_proxy_config(resolved)
        .await
        .map_err(|error| format!("保存动态代理端口失败: {error}"))
}

fn admin_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_millis(800))
        .timeout(CORE_REQUEST_TIMEOUT)
        .build()
        .map_err(|error| format!("创建 Core 管理客户端失败: {error}"))
}

fn proxy_origin(address: &str, port: u16) -> String {
    let host = match address {
        "0.0.0.0" => "127.0.0.1".to_string(),
        "::" => "::1".to_string(),
        value => value.to_string(),
    };
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host
    };
    format!("http://{host}:{port}")
}

fn imagegen_loopback_origin(address: &str, port: u16) -> Option<String> {
    if port == 0 {
        return None;
    }
    let address = match address {
        "0.0.0.0" | "localhost" => "127.0.0.1",
        "::" => "::1",
        value => value,
    };
    let address: std::net::IpAddr = address.parse().ok()?;
    address
        .is_loopback()
        .then(|| proxy_origin(&address.to_string(), port))
}

fn candidate_ports(config_dir: &Path, config: &ProxyConfig) -> Vec<(String, u16)> {
    let mut candidates = Vec::new();
    if let Ok(record) = read_runtime_record(config_dir) {
        candidates.push((record.address, record.port));
    }
    if config.listen_port != 0
        && !candidates
            .iter()
            .any(|(address, port)| address == &config.listen_address && *port == config.listen_port)
    {
        candidates.push((config.listen_address.clone(), config.listen_port));
    }
    if candidates.is_empty() {
        candidates.push(("127.0.0.1".to_string(), 15721));
    }
    candidates
}

fn resolve_bundled_core_path() -> Result<PathBuf, String> {
    if let Ok(path) = std::env::var("YUANHENG_CORE_SOURCE") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Ok(path);
        }
    }

    let current_exe =
        std::env::current_exe().map_err(|error| format!("获取 Desktop 路径失败: {error}"))?;
    let sibling = current_exe
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(CORE_EXECUTABLE_NAME);
    if sibling.is_file() {
        return Ok(sibling);
    }

    Err(format!(
        "未找到 YuanHeng Core sidecar：{}",
        sibling.display()
    ))
}

fn core_root(config_dir: &Path) -> PathBuf {
    config_dir.join("core")
}

fn current_core_path(config_dir: &Path) -> PathBuf {
    core_root(config_dir)
        .join("current")
        .join(CORE_EXECUTABLE_NAME)
}

fn runtime_record_path(config_dir: &Path) -> PathBuf {
    core_root(config_dir).join(CORE_RUNTIME_FILE)
}

fn admin_token_path(config_dir: &Path) -> PathBuf {
    core_root(config_dir).join(CORE_ADMIN_TOKEN_FILE)
}

fn hash_file(path: &Path) -> Result<String, String> {
    let mut file =
        fs::File::open(path).map_err(|error| format!("读取 {} 失败: {error}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| format!("读取 {} 失败: {error}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn install_versioned_core(config_dir: &Path, source: &Path) -> Result<InstalledCore, String> {
    let id = hash_file(source)?;
    let version_dir = core_root(config_dir).join("versions").join(&id);
    let destination = version_dir.join(CORE_EXECUTABLE_NAME);
    fs::create_dir_all(&version_dir).map_err(|error| format!("创建 Core 版本目录失败: {error}"))?;

    if !destination.is_file() || hash_file(&destination).ok().as_deref() != Some(id.as_str()) {
        let temporary = destination.with_extension(format!("tmp.{}", std::process::id()));
        fs::copy(source, &temporary).map_err(|error| format!("安装 Core 二进制失败: {error}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&temporary, fs::Permissions::from_mode(0o755))
                .map_err(|error| format!("设置 Core 执行权限失败: {error}"))?;
        }
        fs::rename(&temporary, &destination)
            .map_err(|error| format!("提交 Core 二进制失败: {error}"))?;
    }

    Ok(InstalledCore {
        id,
        path: version_dir,
    })
}

fn activate_core_version(config_dir: &Path, version_dir: &Path) -> Result<(), String> {
    if !version_dir.join(CORE_EXECUTABLE_NAME).is_file() {
        return Err("候选 Core 二进制不存在，未切换版本".to_string());
    }
    let root = core_root(config_dir);
    fs::create_dir_all(&root).map_err(|error| format!("创建 Core 目录失败: {error}"))?;
    let current = root.join("current");

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let temporary = root.join(format!("current.tmp.{}", std::process::id()));
        let _ = fs::remove_file(&temporary);
        symlink(version_dir, &temporary)
            .map_err(|error| format!("创建 Core 版本链接失败: {error}"))?;
        if current.is_dir() && !current.is_symlink() {
            return Err(format!(
                "Core current 路径不是符号链接: {}",
                current.display()
            ));
        }
        fs::rename(&temporary, &current).map_err(|error| format!("切换 Core 版本失败: {error}"))?;
    }

    #[cfg(windows)]
    {
        fs::create_dir_all(&current)
            .map_err(|error| format!("创建 Core current 目录失败: {error}"))?;
        let source = version_dir.join(CORE_EXECUTABLE_NAME);
        let destination = current.join(CORE_EXECUTABLE_NAME);
        // 先准备完整文件再替换；复制失败不会截断旧二进制。
        let temporary = current.join("yuanheng-core.next.exe");
        fs::copy(source, &temporary).map_err(|error| format!("准备 Core 版本失败: {error}"))?;
        fs::rename(&temporary, &destination)
            .map_err(|error| format!("切换 Core 版本失败: {error}"))?;
    }

    Ok(())
}

fn ensure_admin_token(config_dir: &Path) -> Result<String, String> {
    if let Ok(token) = read_admin_token(config_dir) {
        if !token.is_empty() {
            return Ok(token);
        }
    }

    let path = admin_token_path(config_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建 Core 目录失败: {error}"))?;
    }
    let token = format!("{}{}", uuid::Uuid::new_v4(), uuid::Uuid::new_v4());
    write_private_file(&path, token.as_bytes())?;
    Ok(token)
}

fn read_admin_token(config_dir: &Path) -> Result<String, String> {
    let path = admin_token_path(config_dir);
    fs::read_to_string(&path)
        .map(|value| value.trim().to_string())
        .map_err(|error| format!("读取 Core 管理令牌失败（{}）: {error}", path.display()))
}

fn write_runtime_record(
    config_dir: &Path,
    info: &ProxyServerInfo,
    binary_id: &str,
) -> Result<(), String> {
    let record = CoreRuntimeRecord {
        pid: std::process::id(),
        #[cfg(windows)]
        process_birth: recovery::process_birth(std::process::id()),
        address: info.address.clone(),
        port: info.port,
        binary_id: binary_id.to_string(),
        updated_at: chrono::Utc::now().to_rfc3339(),
        #[cfg(target_os = "macos")]
        detached_identity: detached::Identity::for_current_core()?,
    };
    let data = serde_json::to_vec_pretty(&record)
        .map_err(|error| format!("序列化 Core 状态失败: {error}"))?;
    write_private_file(&runtime_record_path(config_dir), &data)
}

fn read_runtime_record(config_dir: &Path) -> Result<CoreRuntimeRecord, String> {
    let path = runtime_record_path(config_dir);
    let data = fs::read(&path)
        .map_err(|error| format!("读取 Core runtime 状态失败（{}）: {error}", path.display()))?;
    serde_json::from_slice(&data).map_err(|error| format!("解析 Core runtime 状态失败: {error}"))
}

fn remove_runtime_record_if_owned(config_dir: &Path, pid: u32) {
    if read_runtime_record(config_dir).is_ok_and(|record| record.pid == pid) {
        let _ = fs::remove_file(runtime_record_path(config_dir));
    }
}

fn write_private_file(path: &Path, data: &[u8]) -> Result<(), String> {
    write_private_file_io(path, data)
        .map_err(|error| format!("写入 {} 失败: {error}", path.display()))
}

fn write_private_file_io(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let parent = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(parent)?;
    // NamedTempFile creates an exclusive file with private permissions on Unix.
    let mut file = tempfile::NamedTempFile::new_in(parent)?;
    file.write_all(data)?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|e| e.error)?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn launchd_label() -> &'static str {
    "com.nanashiwang.yuanhengswitch.core"
}

#[cfg(target_os = "macos")]
fn launchd_plist_path() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "无法获取用户主目录".to_string())?;
    Ok(home
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{}.plist", launchd_label())))
}

#[cfg(target_os = "macos")]
fn launchd_domain() -> String {
    format!("gui/{}", unsafe { libc_getuid() })
}

#[cfg(target_os = "macos")]
unsafe fn libc_getuid() -> u32 {
    unsafe extern "C" {
        fn getuid() -> u32;
    }
    unsafe { getuid() }
}

#[cfg(target_os = "macos")]
fn launchd_plist(config_dir: &Path) -> Result<String, String> {
    let executable = current_core_path(config_dir);
    let log_dir = core_root(config_dir).join("logs");
    fs::create_dir_all(&log_dir).map_err(|error| format!("创建 Core 日志目录失败: {error}"))?;
    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{executable}</string>
    <string>run</string>
    <string>--config-dir</string>
    <string>{config_dir}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>ThrottleInterval</key>
  <integer>2</integer>
  <key>StandardOutPath</key>
  <string>{stdout}</string>
  <key>StandardErrorPath</key>
  <string>{stderr}</string>
</dict>
</plist>
"#,
        label = xml_escape(launchd_label()),
        executable = xml_escape(&executable.display().to_string()),
        config_dir = xml_escape(&config_dir.display().to_string()),
        stdout = xml_escape(&log_dir.join("core.stdout.log").display().to_string()),
        stderr = xml_escape(&log_dir.join("core.stderr.log").display().to_string()),
    ))
}

#[cfg(target_os = "macos")]
const PLIST_PERMISSION_HINT: &str =
    "~/Library/LaunchAgents 无写入权限，目录属主可能是 root，或目录已被只读锁定";

#[cfg(target_os = "macos")]
fn plist_write_denied(e: &std::io::Error) -> bool {
    matches!(
        e.kind(),
        std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem
    )
}

#[cfg(target_os = "macos")]
fn install_platform_service(config_dir: &Path, plist: &Path) -> Result<bool, String> {
    let content = launchd_plist(config_dir)?;
    if fs::read_to_string(plist).ok().as_deref() == Some(&content) {
        return Ok(true);
    }
    match write_private_file_io(plist, content.as_bytes()) {
        Ok(()) => Ok(true),
        Err(e) if plist_write_denied(&e) => {
            log::warn!("[Core] {PLIST_PERMISSION_HINT} ({e})");
            Ok(false)
        }
        Err(e) => Err(format!("写入 Core LaunchAgent 配置失败: {e}")),
    }
}

#[cfg(target_os = "macos")]
async fn start_or_restart_macos(
    dir: &Path,
    config: &ProxyConfig,
    restart: bool,
) -> Result<Option<u32>, String> {
    recovery::launchd_state(dir)?; // Reject a foreign registration before changing its plist.
    let plist = launchd_plist_path()?;
    let writable = install_platform_service(dir, &plist)?;
    let start = async {
        match recovery::launchd_state(dir)? {
            recovery::LaunchdState::Registered { .. } => {
                let service = format!("{}/{}", launchd_domain(), launchd_label());
                if restart {
                    command_checked("launchctl", &["kickstart", "-k", &service])?;
                } else {
                    command_checked("launchctl", &["kickstart", &service])?;
                }
                Ok(None)
            }
            recovery::LaunchdState::Absent => {
                if restart {
                    detached::stop(dir).await?;
                }
                // A plist error alone does not authorize replacing a live or unknown process.
                recovery::require_stopped(dir, config).await?;
                if writable {
                    recovery::start_launchd(dir, &launchd_domain(), &plist)?;
                    Ok(None)
                } else {
                    log::warn!("[Core] LaunchAgent 未注册，改用独立进程启动 YuanHeng Core");
                    spawn_detached_core(dir).map(Some).map_err(|error| {
                        format!("{PLIST_PERMISSION_HINT}。独立 Core 降级启动失败：{error}")
                    })
                }
            }
        }
    }
    .await;
    if writable {
        start
    } else {
        start.map_err(|e| format!("{PLIST_PERMISSION_HINT}。{e}"))
    }
}

#[cfg(target_os = "macos")]
async fn stop_platform_service(dir: &Path) -> Result<(), String> {
    match recovery::launchd_state(dir)? {
        recovery::LaunchdState::Registered { .. } => {
            let service = format!("{}/{}", launchd_domain(), launchd_label());
            command_checked("launchctl", &["bootout", &service])
        }
        recovery::LaunchdState::Absent => detached::stop(dir).await,
    }
}

#[cfg(not(target_os = "macos"))]
fn start_platform_service(config_dir: &Path) -> Result<(), String> {
    spawn_detached_core(config_dir).map(|_| ())
}

#[cfg(not(target_os = "macos"))]
fn restart_platform_service(config_dir: &Path) -> Result<(), String> {
    let _ = stop_platform_service(config_dir);
    spawn_detached_core(config_dir).map(|_| ())
}

#[cfg(not(target_os = "macos"))]
fn stop_platform_service(config_dir: &Path) -> Result<(), String> {
    let record = match read_runtime_record(config_dir) {
        Ok(record) => record,
        Err(_) => return Ok(()),
    };
    #[cfg(unix)]
    {
        command_checked("kill", &["-TERM", &record.pid.to_string()])
    }
    #[cfg(windows)]
    {
        command_checked("taskkill", &["/PID", &record.pid.to_string(), "/T", "/F"])
    }
}

fn spawn_detached_core(config_dir: &Path) -> Result<u32, String> {
    let mut command = Command::new(current_core_path(config_dir));
    command.arg("run").arg("--config-dir").arg(config_dir);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        const DETACHED_PROCESS: u32 = 0x00000008;
        command.creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
    }
    #[cfg(target_os = "macos")]
    {
        use std::{os::unix::process::CommandExt, process::Stdio};
        let log_dir = core_root(config_dir).join("logs");
        fs::create_dir_all(&log_dir).map_err(|e| format!("创建 Core 日志目录失败: {e}"))?;
        use std::os::unix::fs::OpenOptionsExt;
        let stdout = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(log_dir.join("core.stdout.log"))
            .map_err(|e| format!("打开 Core 日志文件失败: {e}"))?;
        let stderr = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(log_dir.join("core.stderr.log"))
            .map_err(|e| format!("打开 Core 日志文件失败: {e}"))?;
        command
            .process_group(0)
            .env(detached::MODE_ENV, "1")
            .stdin(Stdio::null())
            .stdout(Stdio::from(stdout))
            .stderr(Stdio::from(stderr));
        let mut child = tokio::process::Command::from(command)
            .spawn()
            .map_err(|e| format!("启动 YuanHeng Core 失败: {e}"))?;
        let pid = child.id().ok_or("未取得独立 Core PID")?;
        tokio::spawn(async move {
            if let Err(e) = child.wait().await {
                log::warn!("[Core] 回收独立 Core 失败: {e}");
            }
        });
        Ok(pid)
    }
    #[cfg(not(target_os = "macos"))]
    {
        command
            .spawn()
            .map(|child| child.id())
            .map_err(|e| format!("启动 YuanHeng Core 失败: {e}"))
    }
}

fn command_checked(program: &str, args: &[&str]) -> Result<(), String> {
    let output = Command::new(program)
        .args(args)
        .output()
        .map_err(|error| format!("执行 {program} 失败: {error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "{program} {} 失败: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

#[cfg(target_os = "macos")]
fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

struct CoreLogger;

impl log::Log for CoreLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        metadata.level() <= log::Level::Info
    }

    fn log(&self, record: &log::Record<'_>) {
        if self.enabled(record.metadata()) {
            eprintln!(
                "{} {:<5} {}",
                chrono::Local::now().format("%Y-%m-%d %H:%M:%S"),
                record.level(),
                record.args()
            );
        }
    }

    fn flush(&self) {}
}

fn init_core_logger() {
    static LOGGER: CoreLogger = CoreLogger;
    static INITIALIZED: OnceLock<()> = OnceLock::new();
    INITIALIZED.get_or_init(|| {
        if log::set_logger(&LOGGER).is_ok() {
            log::set_max_level(log::LevelFilter::Info);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::proxy_origin;
    #[cfg(target_os = "macos")]
    use super::xml_escape;
    #[cfg(windows)]
    use super::CORE_EXECUTABLE_NAME;
    use super::{activate_core_version, current_core_path, install_versioned_core};

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn accio_idle_core_upgrade_finishes_before_launch_revision_is_read() {
        use axum::{
            extract::Json,
            http::StatusCode,
            routing::{get, post},
            Router,
        };
        use std::sync::{Arc, Mutex};
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("next.bin");
        std::fs::write(&source, b"next-core").unwrap();
        let next = install_versioned_core(dir.path(), &source).unwrap();
        let old_source = dir.path().join("old.bin");
        std::fs::write(&old_source, b"old-core").unwrap();
        let old = install_versioned_core(dir.path(), &old_source).unwrap();
        activate_core_version(dir.path(), &old.path).unwrap();
        super::write_private_file(&super::admin_token_path(dir.path()), b"synthetic-admin")
            .unwrap();
        let db = Arc::new(crate::database::Database::memory().unwrap());
        crate::accio_work::save_configuration(&db, crate::accio_work::synthetic_profile()).unwrap();
        let previous_revision = crate::accio_work::load(&db)
            .unwrap()
            .unwrap()
            .revision()
            .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut config = db.get_proxy_config().await.unwrap();
        config.listen_address = "127.0.0.1".into();
        config.listen_port = port;
        db.update_proxy_config(config).await.unwrap();
        let info: super::CoreInfo = serde_json::from_value(serde_json::json!({
            "protocolVersion":0,"version":"synthetic-old","buildProfile":"release","pid":42,
            "binaryId":old.id,"configDir":"synthetic",
            "status":crate::proxy::ProxyStatus {running:true,address:"127.0.0.1".into(),port,..Default::default()}
        })).unwrap();
        let state = Arc::new(Mutex::new(info));
        let events = Arc::new(Mutex::new(Vec::new()));
        let (read_state, switch_state) = (state.clone(), state.clone());
        let (switch_events, launch_events) = (events.clone(), events.clone());
        let (switch_db, launch_db) = (db.clone(), db.clone());
        let next_id = next.id.clone();
        let router = Router::new()
            .route(
                "/__yuanheng/core/info",
                get(move || {
                    let s = read_state.clone();
                    async move { Json(s.lock().unwrap().clone()) }
                }),
            )
            .route(
                "/__yuanheng/core/shutdown",
                post(move || {
                    let (s, e, db, id) = (
                        switch_state.clone(),
                        switch_events.clone(),
                        switch_db.clone(),
                        next_id.clone(),
                    );
                    async move {
                        e.lock().unwrap().push("upgrade");
                        let mut p = crate::accio_work::load(&db).unwrap().unwrap();
                        p.capability = crate::accio_work::new_capability();
                        crate::accio_work::save(&db, &p).unwrap();
                        let mut info = s.lock().unwrap();
                        info.binary_id = id;
                        info.protocol_version = super::CORE_PROTOCOL_VERSION;
                        StatusCode::OK
                    }
                }),
            )
            .route(
                "/__yuanheng/core/accio/launch",
                post(move |Json(body): Json<serde_json::Value>| {
                    let (e, db) = (launch_events.clone(), launch_db.clone());
                    async move {
                        e.lock().unwrap().push("launch");
                        if body["revision"]
                            == crate::accio_work::load(&db)
                                .unwrap()
                                .unwrap()
                                .revision()
                                .unwrap()
                        {
                            StatusCode::OK
                        } else {
                            StatusCode::CONFLICT
                        }
                    }
                }),
            );
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let result = super::CoreSupervisor::new(dir.path().into())
            .launch_accio_from(&db, "/Applications/Accio.app".into(), &source, true)
            .await;
        task.abort();
        let _ = task.await;
        result.unwrap();
        assert_eq!(*events.lock().unwrap(), vec!["upgrade", "launch"]);
        assert_eq!(
            std::fs::read(current_core_path(dir.path())).unwrap(),
            b"next-core"
        );
        assert_ne!(
            previous_revision,
            crate::accio_work::load(&db)
                .unwrap()
                .unwrap()
                .revision()
                .unwrap()
        );
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn accio_launch_checks_core_identity_before_post_and_reads_fresh_revision() {
        use axum::{
            extract::Json,
            http::{HeaderMap, StatusCode},
            routing::{get, post},
            Router,
        };
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        // (old binary, old protocol, require release identity, launch succeeds)
        for (old_binary, old_protocol, require_bundled, succeeds) in [
            (true, false, true, true),
            (true, true, true, true),
            (false, false, true, true),
            (false, false, true, false),
            (true, false, false, true),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let source = dir.path().join("bundled.bin");
            std::fs::write(&source, b"bundled-core").unwrap();
            let bundled = install_versioned_core(dir.path(), &source).unwrap();
            let old_source = dir.path().join("old.bin");
            std::fs::write(&old_source, b"old-core").unwrap();
            let old = install_versioned_core(dir.path(), &old_source).unwrap();
            activate_core_version(
                dir.path(),
                if old_binary { &old.path } else { &bundled.path },
            )
            .unwrap();
            super::write_private_file(&super::admin_token_path(dir.path()), b"synthetic-admin")
                .unwrap();
            let db = Arc::new(crate::database::Database::memory().unwrap());
            let original = crate::accio_work::synthetic_profile();
            crate::accio_work::save_configuration(&db, original.clone()).unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let mut config = db.get_proxy_config().await.unwrap();
            config.listen_port = port;
            config.listen_address = "127.0.0.1".into();
            db.update_proxy_config(config).await.unwrap();
            let info: super::CoreInfo = serde_json::from_value(serde_json::json!({
                "protocolVersion": if old_protocol { 0 } else { super::CORE_PROTOCOL_VERSION },
                "version": "synthetic", "buildProfile": "release", "pid": 42,
                "binaryId": if old_binary { &old.id } else { &bundled.id }, "configDir": "synthetic",
                "status": crate::proxy::ProxyStatus {
                    running: true, address: "127.0.0.1".into(), port,
                    active_connections: if old_binary { 1 } else { 0 }, ..Default::default()
                }
            })).unwrap();
            let posts = Arc::new(AtomicUsize::new(0));
            let stops = Arc::new(AtomicUsize::new(0));
            let revisions = Arc::new(AtomicUsize::new(0));
            let (get_db, post_db) = (db.clone(), db.clone());
            let (post_count, stop_count, fresh_count) =
                (posts.clone(), stops.clone(), revisions.clone());
            let router = Router::new()
                .route(
                    "/__yuanheng/core/info",
                    get(move || {
                        let db = get_db.clone();
                        let info = info.clone();
                        async move {
                            // Model a capability rotation during readiness/upgrade.
                            let mut profile = crate::accio_work::load(&db).unwrap().unwrap();
                            profile.capability = crate::accio_work::new_capability();
                            crate::accio_work::save(&db, &profile).unwrap();
                            Json(info)
                        }
                    }),
                )
                .route(
                    "/__yuanheng/core/accio/launch",
                    post(
                        move |headers: HeaderMap, Json(body): Json<serde_json::Value>| {
                            let db = post_db.clone();
                            let count = post_count.clone();
                            let fresh = fresh_count.clone();
                            async move {
                                count.fetch_add(1, Ordering::SeqCst);
                                if headers.get("authorization").and_then(|v| v.to_str().ok())
                                    == Some("Bearer synthetic-admin")
                                    && body["revision"]
                                        == crate::accio_work::load(&db)
                                            .unwrap()
                                            .unwrap()
                                            .revision()
                                            .unwrap()
                                {
                                    fresh.fetch_add(1, Ordering::SeqCst);
                                }
                                if succeeds {
                                    StatusCode::OK
                                } else {
                                    StatusCode::CONFLICT
                                }
                            }
                        },
                    ),
                )
                .route(
                    "/__yuanheng/core/shutdown",
                    post(move || {
                        let count = stop_count.clone();
                        async move {
                            count.fetch_add(1, Ordering::SeqCst);
                            StatusCode::CONFLICT
                        }
                    }),
                );
            let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
            let result = super::CoreSupervisor::new(dir.path().into())
                .launch_accio_from(
                    &db,
                    std::path::PathBuf::from("/Applications/Accio.app"),
                    &source,
                    require_bundled,
                )
                .await;
            task.abort();
            let _ = task.await;
            let blocked = old_protocol || (old_binary && require_bundled);
            assert_eq!(posts.load(Ordering::SeqCst), if blocked { 0 } else { 1 });
            assert_eq!(
                revisions.load(Ordering::SeqCst),
                if blocked { 0 } else { 1 }
            );
            assert_eq!(stops.load(Ordering::SeqCst), 0);
            if blocked {
                assert!(result.unwrap_err().contains("Core 更新尚未完成"));
            } else {
                assert_eq!(result.is_ok(), succeeds);
            }
            assert_eq!(
                std::fs::read(current_core_path(dir.path())).unwrap(),
                if old_binary {
                    b"old-core".as_slice()
                } else {
                    b"bundled-core".as_slice()
                }
            );
            let updated = crate::accio_work::load(&db).unwrap().unwrap();
            assert_ne!(updated.capability, original.capability);
            assert_eq!(updated.model, original.model);
            assert_eq!(updated.group, original.group);
        }
    }

    #[tokio::test]
    async fn failed_info_probe_preserves_existing_core_for_http_decode_and_timeout() {
        use axum::{http::StatusCode, response::IntoResponse, routing::get, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        for (failure, expected) in [
            (0, "status=500"),
            (1, "kind=decode"),
            (2, "kind=timeout"),
            (3, "CORE_PORT_MISMATCH"),
        ] {
            let calls = std::sync::Arc::new(AtomicUsize::new(0));
            let seen = calls.clone();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let router = Router::new().route(
                "/__yuanheng/core/info",
                get(move || {
                    seen.fetch_add(1, Ordering::SeqCst);
                    async move {
                        match failure {
                            0 => (StatusCode::INTERNAL_SERVER_ERROR, "private-probe-body")
                                .into_response(),
                            1 => (StatusCode::OK, "{private-probe-body").into_response(),
                            3 => (StatusCode::NOT_FOUND, "private-probe-body").into_response(),
                            _ => {
                                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                                (StatusCode::OK, "{}").into_response()
                            }
                        }
                    }
                }),
            );
            let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
            let dir = tempfile::tempdir().unwrap();
            let source = dir.path().join("old.bin");
            std::fs::write(&source, b"old-core").unwrap();
            let old = install_versioned_core(dir.path(), &source).unwrap();
            activate_core_version(dir.path(), &old.path).unwrap();
            let source = dir.path().join("new.bin");
            std::fs::write(&source, b"new-core").unwrap();
            super::write_private_file(&super::admin_token_path(dir.path()), b"private-admin-token")
                .unwrap();
            let db = crate::database::Database::memory().unwrap();
            let mut config = db.get_proxy_config().await.unwrap();
            config.listen_address = "127.0.0.1".into();
            config.listen_port = port;
            db.update_proxy_config(config).await.unwrap();
            let error = super::CoreSupervisor::new(dir.path().into())
                .ensure_running_from(&db, &source)
                .await
                .unwrap_err();
            task.abort();
            let _ = task.await;
            assert!(error.contains(expected), "{error}");
            assert!(error.contains("state=listening"), "{error}");
            assert!(error.contains("elapsed_ms="), "{error}");
            assert!(!error.contains("private"), "{error}");
            assert_eq!(
                calls.load(Ordering::SeqCst),
                if failure == 2 { 3 } else { 1 }
            );
            assert_eq!(
                std::fs::read(current_core_path(dir.path())).unwrap(),
                b"old-core"
            );
            assert_eq!(
                std::fs::read_dir(super::core_root(dir.path()).join("versions"))
                    .unwrap()
                    .count(),
                1
            );
        }
    }

    #[tokio::test]
    async fn core_start_confirms_transient_timeout_but_status_stays_single_attempt() {
        use axum::{routing::get, Json, Router};
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        for confirm_start in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let source = dir.path().join("core.bin");
            std::fs::write(&source, b"existing-core").unwrap();
            let old = install_versioned_core(dir.path(), &source).unwrap();
            activate_core_version(dir.path(), &old.path).unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            super::write_runtime_record(
                dir.path(),
                &crate::proxy::ProxyServerInfo {
                    address: "127.0.0.1".into(),
                    port,
                    started_at: String::new(),
                },
                &old.id,
            )
            .unwrap();
            let calls = Arc::new(AtomicUsize::new(0));
            let seen = calls.clone();
            let info = serde_json::json!({
                "protocolVersion": super::CORE_PROTOCOL_VERSION, "version":"synthetic",
                "buildProfile":"test", "pid":std::process::id(), "binaryId":old.id,
                "configDir":"test", "status":crate::proxy::ProxyStatus {
                    running: true, port, active_connections: 1, ..Default::default()
                }
            });
            let router = Router::new().route(
                "/__yuanheng/core/info",
                get(move || {
                    let first = seen.fetch_add(1, Ordering::SeqCst) == 0;
                    let info = info.clone();
                    async move {
                        if first {
                            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                        }
                        Json(info)
                    }
                }),
            );
            let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
            let db = crate::database::Database::memory().unwrap();
            let mut config = db.get_proxy_config().await.unwrap();
            config.listen_address = "127.0.0.1".into();
            config.listen_port = port;
            db.update_proxy_config(config.clone()).await.unwrap();
            let supervisor = super::CoreSupervisor::new(dir.path().into());
            let result = if confirm_start {
                supervisor.ensure_running_from(&db, &source).await
            } else {
                supervisor.query_info("private-token", &config).await
            };
            task.abort();
            let _ = task.await;
            if confirm_start {
                let info = result.unwrap();
                assert_eq!(info.pid, std::process::id());
                assert_eq!(info.status.active_connections, 1);
                assert_eq!(calls.load(Ordering::SeqCst), 2);
            } else {
                assert!(result.unwrap_err().contains("kind=timeout"));
                assert_eq!(calls.load(Ordering::SeqCst), 1);
            }
            assert_eq!(
                std::fs::read(current_core_path(dir.path())).unwrap(),
                b"existing-core"
            );
        }
    }

    #[tokio::test]
    async fn live_pid_with_unavailable_info_does_not_replace_current() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("old.bin");
        std::fs::write(&source, b"old-core").unwrap();
        let old = install_versioned_core(dir.path(), &source).unwrap();
        activate_core_version(dir.path(), &old.path).unwrap();
        super::write_runtime_record(
            dir.path(),
            &crate::proxy::ProxyServerInfo {
                address: "127.0.0.1".into(),
                port,
                started_at: String::new(),
            },
            &old.id,
        )
        .unwrap();
        let source = dir.path().join("new.bin");
        std::fs::write(&source, b"new-core").unwrap();
        let db = crate::database::Database::memory().unwrap();
        let mut config = db.get_proxy_config().await.unwrap();
        config.listen_address = "127.0.0.1".into();
        config.listen_port = port;
        db.update_proxy_config(config).await.unwrap();
        let error = super::CoreSupervisor::new(dir.path().into())
            .ensure_running_from(&db, &source)
            .await
            .unwrap_err();
        assert!(error.contains("state=alive"), "{error}");
        assert_eq!(
            std::fs::read(current_core_path(dir.path())).unwrap(),
            b"old-core"
        );
    }

    #[tokio::test]
    async fn core_info_probe_does_not_follow_redirects() {
        use axum::{http::StatusCode, routing::get, Router};
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let destination = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let destination_port = destination.local_addr().unwrap().port();
        let destination_task = tokio::spawn(async move {
            axum::serve(
                destination,
                Router::new().fallback(move || {
                    seen.fetch_add(1, Ordering::SeqCst);
                    async { StatusCode::OK }
                }),
            )
            .await
            .unwrap();
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new().route(
                    "/__yuanheng/core/info",
                    get(move || async move {
                        (
                            StatusCode::TEMPORARY_REDIRECT,
                            [(
                                "location",
                                format!("http://127.0.0.1:{destination_port}/private-destination"),
                            )],
                        )
                    }),
                ),
            )
            .await
            .unwrap();
        });
        let dir = tempfile::tempdir().unwrap();
        let config = crate::proxy::ProxyConfig {
            listen_port: port,
            listen_address: "127.0.0.1".into(),
            ..Default::default()
        };
        let error = super::CoreSupervisor::new(dir.path().into())
            .query_info("private-token", &config)
            .await
            .unwrap_err();
        task.abort();
        destination_task.abort();
        let _ = task.await;
        let _ = destination_task.await;
        assert!(error.contains("status=307"));
        assert!(!error.contains("private"));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn failed_upgrade_never_rolls_back_over_a_listening_core() {
        use axum::{
            http::StatusCode,
            routing::{get, post},
            Router,
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new()
                    .route(
                        "/__yuanheng/core/info",
                        get(|| async { StatusCode::INTERNAL_SERVER_ERROR }),
                    )
                    .route(
                        "/__yuanheng/core/shutdown",
                        post(|| async { StatusCode::SERVICE_UNAVAILABLE }),
                    ),
            )
            .await
            .unwrap();
        });
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("old.bin");
        std::fs::write(&source, b"old-core").unwrap();
        let old = install_versioned_core(dir.path(), &source).unwrap();
        activate_core_version(dir.path(), &old.path).unwrap();
        let source = dir.path().join("new.bin");
        std::fs::write(&source, b"new-core").unwrap();
        let next = install_versioned_core(dir.path(), &source).unwrap();
        let config = crate::proxy::ProxyConfig {
            listen_port: port,
            listen_address: "127.0.0.1".into(),
            ..Default::default()
        };
        let previous = serde_json::from_value(serde_json::json!({
            "protocolVersion": super::CORE_PROTOCOL_VERSION, "version": "synthetic",
            "buildProfile":"test", "pid":42, "binaryId":old.id, "configDir":"test",
            "status": crate::proxy::ProxyStatus::default()
        }))
        .unwrap();
        let error = super::CoreSupervisor::new(dir.path().into())
            .upgrade_idle_core("synthetic", &config, &next, &previous)
            .await
            .unwrap_err();
        task.abort();
        let _ = task.await;
        assert!(error.contains("state=listening"), "{error}");
        assert!(error.contains("status=500"), "{error}");
        assert_eq!(
            std::fs::read(current_core_path(dir.path())).unwrap(),
            b"new-core"
        );
    }

    #[test]
    fn imagegen_credentials_only_target_literal_loopback_addresses() {
        for address in [
            "127.0.0.1",
            "127.0.0.2",
            "::1",
            "localhost",
            "0.0.0.0",
            "::",
        ] {
            assert!(super::imagegen_loopback_origin(address, 15721).is_some());
        }
        for address in [
            "192.168.1.10",
            "example.test",
            "localhost.example.test",
            "127.0.0.1@example.test",
            "[::1]",
        ] {
            assert!(super::imagegen_loopback_origin(address, 15721).is_none());
        }
        assert!(super::imagegen_loopback_origin("127.0.0.1", 0).is_none());
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn imagegen_credentials_never_follow_redirects_or_replay_a_post() {
        use axum::{
            http::StatusCode,
            routing::{get, post},
            Json, Router,
        };
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let (_cleanup, db, entries) = crate::imagegen_core::test_support::fixture();
        let calls = Arc::new(AtomicUsize::new(0));
        let fallback_calls = Arc::new(AtomicUsize::new(0));
        let fallback_seen = fallback_calls.clone();
        let fallback = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fallback_port = fallback.local_addr().unwrap().port();
        let fallback_router = Router::new().fallback(move || {
            let seen = fallback_seen.clone();
            async move {
                seen.fetch_add(1, Ordering::SeqCst);
                StatusCode::OK
            }
        });
        let fallback_task = tokio::spawn(async move {
            axum::serve(fallback, fallback_router).await.unwrap();
        });
        let first = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let first_port = first.local_addr().unwrap().port();
        let seen = calls.clone();
        let info = serde_json::json!({
            "protocolVersion": super::CORE_PROTOCOL_VERSION, "version": "synthetic",
            "buildProfile":"test", "pid":0, "binaryId":"test", "configDir":"test",
            "status": crate::proxy::ProxyStatus::default()
        });
        let first_router = Router::new()
            .route(
                "/__yuanheng/core/info",
                get(move || {
                    let info = info.clone();
                    async move { Json(info) }
                }),
            )
            .route(
                "/__yuanheng/core/imagegen/credentials",
                post(move || {
                    seen.fetch_add(1, Ordering::SeqCst);
                    async move {
                        (
                            StatusCode::TEMPORARY_REDIRECT,
                            [(
                                "location",
                                format!("http://127.0.0.1:{fallback_port}/capture"),
                            )],
                        )
                    }
                }),
            );
        let first_task = tokio::spawn(async move {
            axum::serve(first, first_router).await.unwrap();
        });
        let dir = tempfile::tempdir().unwrap();
        super::write_private_file(&super::admin_token_path(dir.path()), b"synthetic-admin")
            .unwrap();
        super::write_runtime_record(
            dir.path(),
            &crate::proxy::ProxyServerInfo {
                address: "127.0.0.1".into(),
                port: first_port,
                started_at: String::new(),
            },
            "synthetic",
        )
        .unwrap();
        let mut config = db.get_proxy_config().await.unwrap();
        config.listen_address = "127.0.0.1".into();
        config.listen_port = fallback_port;
        db.update_proxy_config(config).await.unwrap();
        let result = super::CoreSupervisor::new(dir.path().into())
            .sync_imagegen_credentials(&db, &entries)
            .await;
        first_task.abort();
        fallback_task.abort();
        let _ = first_task.await;
        let _ = fallback_task.await;
        assert!(result.is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(fallback_calls.load(Ordering::SeqCst), 0);
        assert!(!result.unwrap_err().contains("synthetic"));
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn accio_core_instance_lock_rejects_duplicates_and_releases_on_close() {
        let dir = tempfile::tempdir().unwrap();
        let first = super::lock_accio_core_instance(dir.path()).unwrap();
        assert!(super::lock_accio_core_instance(dir.path()).is_err());
        drop(first);
        assert!(super::lock_accio_core_instance(dir.path()).is_ok());
    }

    #[test]
    fn proxy_origin_normalizes_bind_all_addresses() {
        assert_eq!(proxy_origin("0.0.0.0", 15721), "http://127.0.0.1:15721");
        assert_eq!(proxy_origin("::", 15721), "http://[::1]:15721");
    }

    #[test]
    fn activating_missing_core_preserves_previous_binary() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.bin");
        std::fs::write(&source, b"old-version").unwrap();
        let installed = install_versioned_core(dir.path(), &source).unwrap();
        activate_core_version(dir.path(), &installed.path).unwrap();
        // 缺失候选版本必须在切换指针或覆盖二进制之前拒绝。
        assert!(activate_core_version(dir.path(), &dir.path().join("missing")).is_err());
        assert_eq!(
            std::fs::read(current_core_path(dir.path())).unwrap(),
            b"old-version"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_locked_core_is_not_truncated_and_switches_after_handle_closes() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("old");
        let next = dir.path().join("next");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::create_dir_all(&next).unwrap();
        std::fs::write(old.join(CORE_EXECUTABLE_NAME), b"old-version").unwrap();
        std::fs::write(next.join(CORE_EXECUTABLE_NAME), b"new-version").unwrap();
        activate_core_version(dir.path(), &old).unwrap();
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(current_core_path(dir.path()))
            .unwrap();
        assert!(activate_core_version(dir.path(), &next).is_err());
        drop(lock);
        assert_eq!(
            std::fs::read(current_core_path(dir.path())).unwrap(),
            b"old-version"
        );
        activate_core_version(dir.path(), &next).unwrap();
        assert_eq!(
            std::fs::read(current_core_path(dir.path())).unwrap(),
            b"new-version"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn launchd_values_are_xml_escaped() {
        assert_eq!(xml_escape("a&<b>\"'"), "a&amp;&lt;b&gt;&quot;&apos;");
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn only_plist_write_permission_errors_allow_detached_mode() {
        use std::io::Error;
        for errno in [libc::EPERM, libc::EACCES, libc::EROFS] {
            assert!(super::plist_write_denied(&Error::from_raw_os_error(errno)));
        }
        for errno in [libc::ENOSPC, libc::ENOENT, libc::EIO] {
            assert!(!super::plist_write_denied(&Error::from_raw_os_error(errno)));
        }
        let dir = tempfile::tempdir().unwrap();
        let plist = dir.path().join("broken");
        std::fs::create_dir(&plist).unwrap();
        assert!(super::install_platform_service(dir.path(), &plist).is_err());
    }
}
