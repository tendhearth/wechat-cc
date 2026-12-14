//! 小岛那一行上的额度小点(设计稿 docs/superpowers/specs/2026-12-14-island-design.md §8)。
//!
//! AI Meter 把各家订阅的额度写在 `<用户的应用数据目录>/aimeter/state.json`,里面有一份排好的 `alerts`。
//! 这里只看其中 `level == "critical"` 的那几条**是哪几家**(`provider`),别的一样不往页面带:账号、文字、数字都留在这个函数里。
//! 那份文件在普通的应用数据目录里,不在别的 app 的沙盒容器里,读它不经过系统的权限询问。
//! 文件不在、读不懂、大得离谱、太久没更新过,一律当没有:小点是锦上添花,宁可不画也不画错。
//!
//! 页面那一头:命令 `island_quota` → `{ critical: ["codex", …] }`(`apps/desktop/src/island/island-host.js` 的 readQuota)。

use serde::{Deserialize, Serialize};
use std::path::Path;
use tauri::{AppHandle, Manager};

/// 现在这份文件一百多 KB。
const MAX_BYTES: u64 = 2 * 1024 * 1024;
/// AI Meter 开着的时候不停地重写这份文件。半小时没动过 ⇒ 它没在跑,里面的提醒还作不作数没人知道,不画。
/// 文件说自己是半小时以后写的也一样不认(时钟被拨过,或者不是它写的)。
const STALE_AFTER_MS: i64 = 30 * 60 * 1000;
const MAX_PROVIDERS: usize = 16;
const MAX_ID_BYTES: usize = 32;

#[derive(Deserialize)]
struct State {
    #[serde(default, rename = "updatedAt")]
    updated_at: Option<serde_json::Value>,
    #[serde(default)]
    alerts: Vec<serde_json::Value>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub(crate) struct Reply {
    pub critical: Vec<String>,
}

/// 家的 id 和会话的来源是同一套写法(claude、codex…)。不像 id 的不往页面送。
fn is_plain_id(text: &str) -> bool {
    !text.is_empty() && text.len() <= MAX_ID_BYTES && text.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

/// 哪几家此刻有「快用完了」的提醒,按文件里的先后,一家只出现一次。
pub(crate) fn critical_providers(bytes: &[u8], now_ms: i64) -> Vec<String> {
    let Ok(state) = serde_json::from_slice::<State>(bytes) else { return Vec::new(); };
    let Some(updated) = state.updated_at.as_ref().and_then(serde_json::Value::as_i64) else { return Vec::new(); };
    if now_ms.saturating_sub(updated).saturating_abs() > STALE_AFTER_MS { return Vec::new(); }
    let mut out: Vec<String> = Vec::new();
    for alert in &state.alerts {
        if alert.get("level").and_then(serde_json::Value::as_str) != Some("critical") { continue; }
        let Some(provider) = alert.get("provider").and_then(serde_json::Value::as_str) else { continue; };
        if !is_plain_id(provider) || out.iter().any(|seen| seen == provider) { continue; }
        out.push(provider.to_string());
        if out.len() == MAX_PROVIDERS { break; }
    }
    out
}

pub(crate) fn read(path: &Path, now_ms: i64) -> Vec<String> {
    use std::io::Read;
    let mut bytes = Vec::new();
    let Ok(file) = std::fs::File::open(path) else { return Vec::new(); };
    if file.take(MAX_BYTES + 1).read_to_end(&mut bytes).is_err() || bytes.len() as u64 > MAX_BYTES { return Vec::new(); }
    critical_providers(&bytes, now_ms)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|since| since.as_millis() as i64).unwrap_or(0)
}

pub(crate) fn reply(app: &AppHandle) -> Reply {
    let critical = app.path().data_dir().ok().map(|dir| read(&dir.join("aimeter").join("state.json"), now_ms())).unwrap_or_default();
    Reply { critical }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_797_260_000_000;

    fn state(updated_at: &str, alerts: &str) -> Vec<u8> {
        format!(r#"{{"version":1,"updatedAt":{updated_at},"providers":[{{"id":"claude"}}],"alerts":{alerts},"spend":{{"today":{{"cost":1.5}}}}}}"#).into_bytes()
    }

    #[test]
    fn only_critical_alerts_count_and_each_provider_once() {
        let alerts = r#"[
            {"id":"a","level":"critical","provider":"gemini","account":"gemini:someone@example.com","window":"five_hour","text":"private words"},
            {"id":"b","level":"warn","provider":"claude","account":"claude:someone@example.com","window":"five_hour","text":"t"},
            {"id":"c","level":"critical","provider":"codex","account":"codex:one@example.com","window":"seven_day","text":"t"},
            {"id":"d","level":"critical","provider":"codex","account":"codex:two@example.com","window":"five_hour","text":"t"}
        ]"#;
        assert_eq!(critical_providers(&state(&NOW.to_string(), alerts), NOW), vec!["gemini".to_string(), "codex".to_string()]);
        assert_eq!(critical_providers(&state(&NOW.to_string(), "[]"), NOW), Vec::<String>::new());
    }

    #[test]
    fn nothing_but_provider_ids_leaves_the_file() {
        let alerts = r#"[{"level":"critical","provider":"codex","account":"codex:one@example.com","text":"private words"}]"#;
        let reply = serde_json::to_string(&Reply { critical: critical_providers(&state(&NOW.to_string(), alerts), NOW) }).expect("json");
        assert_eq!(reply, r#"{"critical":["codex"]}"#);
    }

    #[test]
    fn a_file_nobody_is_updating_is_ignored() {
        let alerts = r#"[{"level":"critical","provider":"codex"}]"#;
        let fresh = NOW - STALE_AFTER_MS;
        assert_eq!(critical_providers(&state(&fresh.to_string(), alerts), NOW), vec!["codex".to_string()]);
        assert!(critical_providers(&state(&(fresh - 1).to_string(), alerts), NOW).is_empty());
        // 说自己是很久以后写的,也不认
        assert!(critical_providers(&state(&(NOW + STALE_AFTER_MS + 1).to_string(), alerts), NOW).is_empty());
        // 没写、写得不是整数
        assert!(critical_providers(&state("null", alerts), NOW).is_empty());
        assert!(critical_providers(&state(r#""yesterday""#, alerts), NOW).is_empty());
        assert!(critical_providers(br#"{"alerts":[{"level":"critical","provider":"codex"}]}"#, NOW).is_empty());
    }

    #[test]
    fn unreadable_shapes_mean_no_alerts() {
        let now = NOW.to_string();
        assert!(critical_providers(b"", NOW).is_empty());
        assert!(critical_providers(b"not json", NOW).is_empty());
        assert!(critical_providers(b"[]", NOW).is_empty());
        assert!(critical_providers(&state(&now, "null"), NOW).is_empty());
        assert!(critical_providers(&state(&now, r#"{"level":"critical","provider":"codex"}"#), NOW).is_empty());
        // 一条读不懂不连累别的
        let mixed = r#"[7, null, "critical", {"level":"critical"}, {"level":"critical","provider":7}, {"level":"CRITICAL","provider":"claude"}, {"level":"critical","provider":"codex"}]"#;
        assert_eq!(critical_providers(&state(&now, mixed), NOW), vec!["codex".to_string()]);
        // 没有 alerts 这一项
        assert!(critical_providers(format!(r#"{{"updatedAt":{now}}}"#).as_bytes(), NOW).is_empty());
    }

    #[test]
    fn provider_names_that_are_not_plain_ids_are_dropped() {
        let long = "x".repeat(MAX_ID_BYTES + 1);
        let alerts = format!(
            r#"[{{"level":"critical","provider":"Codex"}},{{"level":"critical","provider":"a b"}},{{"level":"critical","provider":"<img>"}},
                {{"level":"critical","provider":""}},{{"level":"critical","provider":"{long}"}},{{"level":"critical","provider":"open-ai_2"}}]"#
        );
        assert_eq!(critical_providers(&state(&NOW.to_string(), &alerts), NOW), vec!["open-ai_2".to_string()]);
        let many: Vec<String> = (0..40).map(|i| format!(r#"{{"level":"critical","provider":"p{i}"}}"#)).collect();
        assert_eq!(critical_providers(&state(&NOW.to_string(), &format!("[{}]", many.join(","))), NOW).len(), MAX_PROVIDERS);
    }

    #[test]
    fn missing_and_oversized_files_mean_no_alerts() {
        let dir = std::env::temp_dir().join(format!("cc-island-quota-{}-{:?}", std::process::id(), std::thread::current().id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("dir");
        let path = dir.join("state.json");
        assert!(read(&path, NOW).is_empty());
        let alerts = r#"[{"level":"critical","provider":"codex"}]"#;
        std::fs::write(&path, state(&NOW.to_string(), alerts)).expect("write");
        assert_eq!(read(&path, NOW), vec!["codex".to_string()]);
        let padded = format!(r#"{{"updatedAt":{NOW},"alerts":{alerts},"pad":"{}"}}"#, "x".repeat(MAX_BYTES as usize));
        std::fs::write(&path, padded).expect("write big");
        assert!(read(&path, NOW).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
