//! Platform token status is independent of the account balance. Only fixed
//! messages cross the IPC boundary, never token names, keys or quota values.
use serde_json::Value;

#[derive(Clone, Copy)]
pub(super) enum TokenKind {
    Shared,
    Image,
}

pub(super) const DUPLICATE: &str =
    "[TOKEN_DUPLICATE] 发现多枚同名统一令牌，请在令牌管理中为其他令牌改名后重试。";
pub(super) const ROUTING: &str =
    "[TOKEN_ROUTING_INVALID] 统一令牌路由配置无效，请在令牌管理中核对多分组路由和首选分组。";
pub(super) const DELETED: &str =
    "[TOKEN_DELETED] 统一令牌已删除，请在元衡客户端的智能体检中恢复统一令牌。";

#[derive(Clone, Copy)]
enum Problem {
    Disabled,
    Expired,
    LocalExpiry,
    Quota,
    Invalid,
}

impl Problem {
    fn message(self, kind: TokenKind) -> String {
        let (prefix, name) = match kind {
            TokenKind::Shared => ("TOKEN", "统一令牌"),
            TokenKind::Image => ("IMAGE_TOKEN", "图片令牌"),
        };
        let (code, reason) = match self {
            Self::Disabled => ("DISABLED", "已停用，请在令牌管理中重新启用后重试。"),
            Self::Expired => ("EXPIRED", "已过期，请在令牌管理中延长有效期后重试。"),
            Self::LocalExpiry => (
                "EXPIRY_CHECK",
                "按本机时间已过期，请核对系统时间和令牌有效期。",
            ),
            Self::Quota => (
                "QUOTA_EXHAUSTED",
                "的独立额度已用完，账号余额与此分开计算。请在令牌管理中调整额度。",
            ),
            Self::Invalid => (
                "STATUS_INVALID",
                "状态异常，请在令牌管理中核对状态、有效期和额度。",
            ),
        };
        format!("[{prefix}_{code}] {name}{reason}")
    }
}

pub(super) fn validate(row: &Value, now: i64, kind: TokenKind) -> Result<(), String> {
    // Explicit server states take priority over the machine clock and quota fields.
    let problem = match row["status"].as_i64() {
        Some(2) => Problem::Disabled,
        Some(3) => Problem::Expired,
        Some(4) => Problem::Quota,
        Some(1) => {
            match row["expired_time"].as_i64() {
                Some(t) if t > 0 && t <= now => return Err(Problem::LocalExpiry.message(kind)),
                // Image tokens require an explicit expiry or the permanent sentinel.
                None | Some(..=-2 | 0) if matches!(kind, TokenKind::Image) => {
                    return Err(Problem::Invalid.message(kind));
                }
                _ => {}
            }
            match (
                row["unlimited_quota"].as_bool(),
                row["remain_quota"].as_i64(),
            ) {
                (Some(true), _) | (_, Some(1..)) => return Ok(()),
                (Some(false), Some(_)) => Problem::Quota,
                _ => Problem::Invalid,
            }
        }
        _ => Problem::Invalid,
    };
    Err(problem.message(kind))
}

// Account and transport errors may contain upstream text. Media submissions
// may expose only the exact locally generated token errors.
pub(super) fn media_error(error: String) -> String {
    use Problem::*;
    if matches!(error.as_str(), DUPLICATE | ROUTING | DELETED)
        || [Disabled, Expired, LocalExpiry, Quota, Invalid]
            .iter()
            .any(|issue| issue.message(TokenKind::Shared) == error)
    {
        error
    } else {
        "无法获取所选创作分组凭据，请重新登录或检查权限".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn server_state_takes_priority_and_media_only_forwards_known_errors() {
        for (status, code) in [
            (2, "DISABLED"),
            (3, "EXPIRED"),
            (4, "QUOTA_EXHAUSTED"),
            (99, "STATUS_INVALID"),
        ] {
            let row = json!({"name":"private-name","status":status,"expired_time":1,
                "unlimited_quota":false,"remain_quota":0});
            for (kind, prefix) in [
                (TokenKind::Shared, "TOKEN"),
                (TokenKind::Image, "IMAGE_TOKEN"),
            ] {
                let error = validate(&row, 10, kind).unwrap_err();
                assert!(error.starts_with(&format!("[{prefix}_{code}]")));
                assert!(!error.contains("private-name"));
                if matches!(kind, TokenKind::Shared) {
                    assert_eq!(media_error(error.clone()), error);
                }
            }
        }
        for error in [DUPLICATE, ROUTING, DELETED] {
            assert_eq!(media_error(error.into()), error);
            assert!(!media_error(format!("{error} private-name")).contains("private-name"));
        }
    }

    #[test]
    fn distinguishes_machine_time_and_quota_from_missing_metadata() {
        let mut row =
            json!({"status":1, "expired_time":10,"unlimited_quota":true,"remain_quota":0});
        for kind in [TokenKind::Shared, TokenKind::Image] {
            assert!(validate(&row, 9, kind).is_ok());
            let error = validate(&row, 10, kind).unwrap_err();
            assert!(error.contains("EXPIRY_CHECK") && error.contains("本机时间"));
        }
        row["expired_time"] = json!(-1);
        row["unlimited_quota"] = json!(false);
        let quota = validate(&row, 10, TokenKind::Shared).unwrap_err();
        assert!(quota.contains("TOKEN_QUOTA_EXHAUSTED") && quota.contains("独立额度"));
        row["remain_quota"] = Value::Null;
        assert!(validate(&row, 10, TokenKind::Shared)
            .unwrap_err()
            .contains("STATUS_INVALID"));
        row["unlimited_quota"] = json!(true);
        row["expired_time"] = Value::Null;
        assert!(validate(&row, 10, TokenKind::Image).is_err());
        assert!(validate(&row, 10, TokenKind::Shared).is_ok());
    }
}
