use super::*;
use futures::StreamExt;

// Serialize readers that can subsequently write. Network waits here never hold
// the proxy, SQLite or the user's configuration write lock.
pub(super) fn account_guard() -> &'static tokio::sync::Mutex<()> {
    static GUARD: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    GUARD.get_or_init(|| tokio::sync::Mutex::new(()))
}

impl YuanhengConnectionStatus {
    pub(super) fn profiles_for_group(&self, group: Option<&str>) -> &PlatformProfiles {
        group
            .and_then(|g| self.group_reasoning_profiles.get(g))
            .unwrap_or(&self.platform_reasoning_profiles)
    }

    pub(super) fn levels_for_group(&self, group: &str) -> HashMap<String, Vec<String>> {
        match self.group_reasoning_profiles.get(group) {
            Some(profiles) => reasoning_profiles_for_models(&self.terminal_models, profiles).0,
            None => self.reasoning_levels.clone(),
        }
    }
}

// Manual refresh and the GUI timer share one snapshot boundary. Never publish
// partial memberships (e.g. one group returning 503), or treat prices as access.
pub(super) async fn load_catalog(
    status: &mut YuanhengConnectionStatus,
    cached: Option<&YuanhengConnectionStatus>,
    client: &reqwest::Client,
    origin: &str,
    cookie: &str,
    owner: &str,
) -> Result<(), String> {
    let cached = cached
        .filter(|s| s.connected && s.user_id.as_deref() == Some(owner) && s.base_url == BASE_URL);
    let (names, snapshot) =
        fetch_model_catalog_at(client, origin, cookie, owner, None, true).await?;
    let mut groups = fetch_json(
        client,
        &format!("{origin}/api/user/self/groups"),
        Some(cookie),
        Some(owner),
    )
    .await
    .and_then(|v| parse_user_groups(&v))?;
    // A malformed group must not poison the healthy groups, or alias one of them.
    groups.retain(|g| check_wire_group(&g.id).is_ok());
    let (terminal, images) = partition_model_catalog(&names);
    let platform = account_profiles(snapshot, cached, owner, &terminal);
    let mut membership: HashMap<String, Vec<String>> = HashMap::new();
    let mut scoped = HashMap::new();
    let group_ids: Vec<_> = groups.iter().map(|g| g.id.clone()).collect();
    let mut reads = futures::stream::iter(group_ids)
        .map(|group| async move {
            let result =
                fetch_model_catalog_at(client, origin, cookie, owner, Some(&group), true).await?;
            Ok::<_, String>((group, result))
        })
        .buffer_unordered(4);
    while let Some(result) = reads.next().await {
        let (group, (mut models, fresh)) = match result {
            // A single unavailable group must not block first sign-in. Do not
            // invent membership, and never publish a partial refresh over a cache.
            Err(error) if cached.is_none() && !is_yuanheng_session_auth_error(&error) => {
                log::warn!("首次登录时分组模型目录不可用，请稍后刷新");
                continue;
            }
            result => result?,
        };
        models.retain(|name| names.binary_search(name).is_ok());
        for name in &models {
            membership
                .entry(name.clone())
                .or_default()
                .push(group.clone());
        }
        let previous = cached.and_then(|s| s.group_reasoning_profiles.get(&group));
        // A missing extension is not a reset. Old servers without scoped
        // metadata keep the account declaration, never another group's data.
        if fresh.is_some() || previous.is_some() {
            let profiles =
                crate::model_reasoning::merge_platform_profiles(fresh, previous, &models);
            scoped.insert(group, profiles);
        }
    }
    for ids in membership.values_mut() {
        ids.sort();
        ids.dedup();
    }
    status.models = names;
    status.groups = groups;
    status.model_groups = membership;
    status.terminal_models = terminal;
    status.image_generation_models = images;
    status.group_reasoning_profiles = scoped;
    status.platform_reasoning_profiles = platform;
    (status.reasoning_levels, status.reasoning_defaults) =
        reasoning_profiles_for_models(&status.terminal_models, &status.platform_reasoning_profiles);
    Ok(())
}

pub(crate) async fn refresh(state: &AppState) -> Result<bool, String> {
    refresh_at(state, &yuanheng_client()?, BASE_URL).await
}

pub(super) async fn refresh_at(
    state: &AppState,
    client: &reqwest::Client,
    origin: &str,
) -> Result<bool, String> {
    let _account = account_guard().lock().await;
    let Some(before) = state.db.get_setting(CACHE_KEY).map_err(|e| e.to_string())? else {
        return Ok(false);
    };
    let cached: YuanhengConnectionStatus =
        serde_json::from_str(&before).map_err(|_| "无效的账号缓存")?;
    if !cached.connected || cached.base_url != BASE_URL {
        return Ok(false);
    }
    let Some(owner) = cached.user_id.as_deref() else {
        return Ok(false);
    };
    let Some(cookie) = get_yuanheng_secret(state, SESSION_COOKIE_KEY)? else {
        return Ok(false);
    };
    device_credentials::check_owner(state, &cookie, owner)?;
    let mut status = cached.clone();
    load_catalog(&mut status, Some(&cached), client, origin, &cookie, owner).await?;
    let changed = status.models != cached.models
        || status.groups != cached.groups
        || status.model_groups != cached.model_groups
        || status.group_reasoning_profiles != cached.group_reasoning_profiles
        || status.platform_reasoning_profiles != cached.platform_reasoning_profiles;
    device_credentials::check_owner(state, &cookie, owner)?;
    if changed {
        let next = serde_json::to_string(&status).map_err(|_| "无法保存档位资料")?;
        if !state
            .db
            .replace_setting_if_current(CACHE_KEY, &before, &next)
            .map_err(|e| e.to_string())?
        {
            return Ok(false);
        }
    }
    let projected = sync_reasoning_for_owner(state, Some(owner)).await?;
    Ok(changed || projected)
}
