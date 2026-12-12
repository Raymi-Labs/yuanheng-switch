use super::*;

// Serialize account snapshot readers that can subsequently write. Network waits
// here never hold the proxy, SQLite, or the user's configuration write lock.
pub(super) fn account_guard() -> &'static tokio::sync::Mutex<()> {
    static GUARD: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    GUARD.get_or_init(|| tokio::sync::Mutex::new(()))
}
pub(crate) async fn refresh(state: &AppState) -> Result<(), String> {
    refresh_at(state, &yuanheng_client()?, BASE_URL).await
}

pub(super) async fn refresh_at(
    state: &AppState,
    client: &reqwest::Client,
    origin: &str,
) -> Result<(), String> {
    let _account = account_guard().lock().await;
    let Some(before) = state.db.get_setting(CACHE_KEY).map_err(|e| e.to_string())? else {
        return Ok(());
    };
    let mut status: YuanhengConnectionStatus =
        serde_json::from_str(&before).map_err(|_| "无效的账号缓存")?;
    if !status.connected || status.base_url != BASE_URL {
        return Ok(());
    }
    let Some(owner) = status.user_id.clone() else {
        return Ok(());
    };
    let Some(cookie) = get_yuanheng_secret(state, SESSION_COOKIE_KEY)? else {
        return Ok(());
    };
    device_credentials::check_owner(state, &cookie, &owner)?;
    let (names, snapshot) =
        fetch_model_catalog_at(client, origin, &cookie, &owner, None, true).await?;
    // The same names may move between groups without changing account inventory.
    let groups = fetch_json(
        client,
        &format!("{origin}/api/user/self/groups"),
        Some(&cookie),
        Some(&owner),
    )
    .await
    .and_then(|v| parse_user_groups(&v))?;
    let mut membership: HashMap<String, Vec<String>> = HashMap::new();
    use futures::StreamExt;
    let group_ids: Vec<_> = groups.iter().map(|g| g.id.clone()).collect();
    let mut reads = futures::stream::iter(group_ids)
        .map(|group| {
            let cookie = &cookie;
            let owner = &owner;
            async move {
                let models =
                    fetch_user_models_at(client, origin, cookie, owner, Some(&group)).await?;
                Ok::<_, String>((group, models))
            }
        })
        .buffer_unordered(4);
    while let Some(result) = reads.next().await {
        let (group, models) = result?;
        for name in models {
            if names.binary_search(&name).is_ok() {
                membership.entry(name).or_default().push(group.clone());
            }
        }
    }
    drop(reads);
    for gs in membership.values_mut() {
        gs.sort();
        gs.dedup()
    }
    let inventory_changed =
        names != status.models || groups != status.groups || membership != status.model_groups;
    status.models = names;
    status.groups = groups;
    status.model_groups = membership;
    (status.terminal_models, status.image_generation_models) =
        partition_model_catalog(&status.models);
    let profiles = account_profiles(snapshot, Some(&status), &owner, &status.terminal_models);
    let changed = inventory_changed || profiles != status.platform_reasoning_profiles;
    if changed {
        status.platform_reasoning_profiles = profiles;
        (status.reasoning_levels, status.reasoning_defaults) = reasoning_profiles_for_models(
            &status.terminal_models,
            &status.platform_reasoning_profiles,
        );
    }
    device_credentials::check_owner(state, &cookie, &owner)?;
    if changed {
        let next = serde_json::to_string(&status).map_err(|_| "无法保存档位资料")?;
        if !state
            .db
            .replace_setting_if_current(CACHE_KEY, &before, &next)
            .map_err(|e| e.to_string())?
        {
            return Ok(());
        }
    }
    // Even an unchanged snapshot may need projection after a user switched providers or repaired a file.
    sync_reasoning_for_owner(state, Some(&owner)).await?;
    Ok(())
}
