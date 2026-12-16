use crate::view::RoutingConfirmation;
use blora_crewrouter::{ApiKeyInfo, Client, Connection, load_connection, save_connection};
use blora_runtime::Runtime;
use blora_types::SessionId;

fn check_binding(
    connection: &Connection,
    key: &ApiKeyInfo,
    confirm: &RoutingConfirmation,
) -> Result<bool, &'static str> {
    if key.id != confirm.key_id || !key.is_owner {
        return Err("目标 CrewRouter Key 已不可访问或不再属于当前账户；未更新队列");
    }
    let oauth_key = connection
        .oauth
        .as_ref()
        .and_then(|oauth| oauth.api_key_id.as_deref());
    let oauth_binding = oauth_key == Some(confirm.key_id.as_str());
    let direct_match = key.key_value.as_deref() == Some(connection.api_key.as_str());
    let harness_binding =
        confirm.harness.is_some() && connection.key_id.as_deref() == Some(confirm.key_id.as_str());
    if !direct_match && !harness_binding && !oauth_binding {
        return Err("当前凭据与确认的 CrewRouter Key 不匹配；未更新路由");
    }
    if confirm.harness.is_none()
        && connection
            .key_id
            .as_deref()
            .or(oauth_key)
            .is_some_and(|bound| bound != confirm.key_id)
    {
        return Err("连接绑定的 Key 已变化；未更新路由");
    }
    Ok(oauth_binding)
}

/// Resolve the current connection to the owned key and the queue or harness
/// binding that a confirmed model switch would apply.
pub(crate) fn prepare_crew_confirmation(model_id: String) -> Result<RoutingConfirmation, String> {
    let connection = load_connection()
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "请先连接 CrewRouter".to_owned())?;
    let client = Client::new(connection.clone());
    let keys = client
        .list_keys()
        .map_err(|error| format!("无法读取 CrewRouter API Key（需 keys.read）：{error}"))?;
    let oauth_key_id = connection
        .oauth
        .as_ref()
        .and_then(|oauth| oauth.api_key_id.as_deref());
    let key = keys
        .iter()
        .find(|key| {
            key.is_owner
                && (connection.key_id.as_deref() == Some(key.id.as_str())
                    || oauth_key_id == Some(key.id.as_str()))
        })
        .or_else(|| {
            keys.iter().find(|key| {
                key.is_owner && key.key_value.as_deref() == Some(connection.api_key.as_str())
            })
        });
    let Some(key) = key else {
        return Err(
            "当前 CrewRouter 凭据无法确定可管理的本人 Key；请使用具备 keys.read/keys.write 权限的 Key"
                .to_owned(),
        );
    };
    let direct_key_match = key.key_value.as_deref() == Some(connection.api_key.as_str());
    let oauth_scoped = oauth_key_id == Some(key.id.as_str());
    let harness_scoped =
        !direct_key_match && !oauth_scoped && connection.key_id.as_deref() == Some(key.id.as_str());
    if !direct_key_match && !oauth_scoped && !harness_scoped {
        return Err(
            "当前 CrewRouter Key 无法安全绑定到本人 API Key；请用本人 Key 重新连接".to_owned(),
        );
    }
    if harness_scoped {
        Ok(RoutingConfirmation {
            model_id,
            queue: Vec::new(),
            key_name: key.name.clone(),
            key_id: key.id.clone(),
            harness: Some("deepseek_harness".to_owned()),
        })
    } else if oauth_scoped {
        Ok(RoutingConfirmation {
            model_id,
            queue: Vec::new(),
            key_name: key.name.clone(),
            key_id: key.id.clone(),
            harness: None,
        })
    } else {
        let mut queue = key.model_ids.clone();
        if queue.is_empty() {
            if let Some(current) = &key.current_model_id {
                queue.push(current.clone());
            }
        }
        queue.retain(|item| item != &model_id);
        queue.insert(0, model_id.clone());
        queue.truncate(10);
        Ok(RoutingConfirmation {
            model_id,
            queue,
            key_name: key.name.clone(),
            key_id: key.id.clone(),
            harness: None,
        })
    }
}

/// Push a prepared confirmation to CrewRouter and persist the connection.
fn apply_crew_confirmation(confirm: &RoutingConfirmation) -> Result<String, String> {
    let mut connection = load_connection()
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "CrewRouter 连接已删除".to_owned())?;
    let client = Client::new(connection.clone());
    let key = client
        .list_keys()
        .ok()
        .and_then(|keys| {
            keys.into_iter()
                .find(|key| key.id == confirm.key_id && key.is_owner)
        })
        .ok_or_else(|| "目标 CrewRouter Key 已不可访问或不再属于当前账户；未更新队列".to_owned())?;
    let oauth_binding = check_binding(&connection, &key, confirm)?;
    let harness = confirm
        .harness
        .as_deref()
        .or(oauth_binding.then_some("deepseek_harness"));
    if let Some(harness) = harness {
        client.set_harness_model(&confirm.key_id, harness, Some(&confirm.model_id))
    } else {
        client.set_key_models(&confirm.key_id, &confirm.queue)
    }
    .map_err(|error| format!("CrewRouter 模型队列更新失败（需 keys.write）：{error}"))?;
    if confirm.harness.is_none() {
        connection.key_id = Some(confirm.key_id.clone());
    }
    save_connection(&connection)
        .map_err(|error| format!("模型路由已更新，但无法保存连接配置：{error}"))?;
    let scope = if confirm.harness.is_some() {
        "DeepSeek Harness 专属模型绑定"
    } else {
        "默认模型队列"
    };
    Ok(format!(
        "已更新 CrewRouter Key「{}」的{scope}",
        confirm.key_name
    ))
}

pub(in crate::provider_dialog) fn confirm_route(
    confirm: RoutingConfirmation,
    runtime: &Runtime,
    session: Option<&SessionId>,
) -> Result<String, String> {
    let status = apply_crew_confirmation(&confirm)?;
    if let Some(session) = session
        && let Err(error) = runtime.set_session_routing(session, "crewrouter", &confirm.model_id)
    {
        return Ok(format!("{status}，但会话路由更新失败：{error}"));
    }
    Ok(status)
}

/// Apply a CrewRouter model switch without a local Runtime, for daemon-backed
/// sessions where the route is written through the daemon API.
pub(crate) fn apply_crew_route(model_id: &str) -> Result<String, String> {
    let confirmation = prepare_crew_confirmation(model_id.to_owned())?;
    apply_crew_confirmation(&confirmation)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confirmation_rejects_stale_key_bindings_and_keys_without_ownership() {
        let mut connection = Connection {
            base_url: String::new(),
            api_key: "local".into(),
            key_id: Some("other".into()),
            oauth: None,
        };
        let mut confirmation = RoutingConfirmation {
            model_id: "model".into(),
            key_id: "target".into(),
            key_name: String::new(),
            queue: Vec::new(),
            harness: None,
        };
        let mut key: ApiKeyInfo = serde_json::from_value(
            serde_json::json!({"id":"target","name":"test","key_value":"local","is_owner":true}),
        )
        .unwrap();
        assert!(check_binding(&connection, &key, &confirmation).is_err());
        connection.key_id = Some("target".into());
        assert_eq!(check_binding(&connection, &key, &confirmation), Ok(false));
        key.key_value = None;
        assert!(check_binding(&connection, &key, &confirmation).is_err());
        confirmation.harness = Some("deepseek_harness".into());
        assert_eq!(check_binding(&connection, &key, &confirmation), Ok(false));
        key.is_owner = false;
        assert!(check_binding(&connection, &key, &confirmation).is_err());
    }
}
