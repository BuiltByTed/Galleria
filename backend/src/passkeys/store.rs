//! Keep the existing users.passkeys JSON representation readable in both
//! directions. Only the signed counter and backup flags change during login.
use super::ceremony::Verified;
use crate::{ApiError, ApiResult};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

struct Account {
    keys: Vec<Value>,
    methods: Vec<String>,
    other_login: bool,
}

fn read(db: &Connection, id: i64) -> ApiResult<Option<Account>> {
    let row = db
        .query_row(
            "SELECT coalesce(nullif(passkeys, 'null'), '[]'), coalesce(auth_methods, '[]'),
                coalesce(password_hash,'') <> '' OR coalesce(google_id,'') <> ''
           FROM users WHERE id = ?1 AND is_active = 1 AND status = 'active'",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                ))
            },
        )
        .optional()?;
    row.map(|(keys, methods, other_login)| {
        Ok(Account {
            keys: serde_json::from_str(&keys)?,
            methods: serde_json::from_str(&methods)?,
            other_login,
        })
    })
    .transpose()
}

fn save(db: &Connection, id: i64, mut account: Account) -> ApiResult<()> {
    let keys = if account.keys.is_empty() {
        account.methods.retain(|s| s != "passkey");
        None
    } else {
        if !account.methods.iter().any(|s| s == "passkey") {
            account.methods.push("passkey".into());
        }
        Some(serde_json::to_string(&account.keys)?)
    };
    db.execute(
        "UPDATE users SET passkeys = ?1, auth_methods = ?2, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?3",
        params![keys, serde_json::to_string(&account.methods)?, id],
    )?;
    Ok(())
}

pub(super) fn list(db: &Connection, user_id: i64) -> ApiResult<Vec<Value>> {
    read(db, user_id)?
        .map(|a| a.keys)
        .ok_or_else(|| ApiError::not_found("User not found"))
}

// Older Galleria versions encoded a base64url credential ID twice. Only
// accept canonical, bounded IDs before using them in a database query.
pub(super) fn decode_id(id: &str) -> Option<Vec<u8>> {
    if id.is_empty() || id.len() > 1364 {
        return None;
    }
    B64.decode(id).ok()
}

pub(super) fn lookup(db: &Connection, id: &str) -> ApiResult<Option<(i64, Value)>> {
    if decode_id(id).is_none() {
        return Ok(None);
    }
    // An ambiguous match must never be resolved by whichever account happens
    // to occur first. Include disabled accounts in the uniqueness check.
    let mut stmt = db.prepare(
        "SELECT u.id, k.value, u.is_active = 1 AND u.status = 'active'
           FROM users u, json_each(CASE WHEN json_valid(u.passkeys) THEN u.passkeys END) k
          WHERE k.type='object' AND json_extract(k.value, '$.credentialID') IN (?1, ?2)
          LIMIT 2",
    )?;
    let mut rows = stmt.query(params![id, B64.encode(id)])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    if !row.get::<_, bool>(2)? {
        return Ok(None);
    }
    let owner = row.get(0)?;
    let key = serde_json::from_str(&row.get::<_, String>(1)?)?;
    Ok(if rows.next()?.is_none() {
        Some((owner, key))
    } else {
        None
    })
}

pub(super) fn add(db: &mut Connection, user_id: i64, key: &Value) -> ApiResult<()> {
    let conflict = || ApiError::conflict("Could not register this passkey");
    let id = key["credentialID"].as_str().ok_or_else(conflict)?;
    let bytes = decode_id(id).ok_or_else(conflict)?;
    // Avoid registering an ID that could itself shadow an old encoded ID.
    let inner_id = String::from_utf8(bytes)
        .ok()
        .filter(|inner| decode_id(inner).is_some());
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let exists: bool = tx.query_row(
        "SELECT EXISTS (
            SELECT 1 FROM users u, json_each(CASE WHEN json_valid(u.passkeys) THEN u.passkeys END) k
             WHERE k.type='object' AND json_extract(k.value, '$.credentialID') IN (?1, ?2, ?3)
        )",
        params![id, B64.encode(id), inner_id],
        |row| row.get(0),
    )?;
    if exists {
        return Err(conflict());
    }
    let mut account = read(&tx, user_id)?.ok_or_else(conflict)?;
    account.keys.push(key.clone());
    save(&tx, user_id, account)?;
    tx.commit()?;
    Ok(())
}

pub(super) fn remove(db: &mut Connection, user: i64, id: &str) -> ApiResult<Value> {
    let missing = || ApiError::not_found("Passkey not found");
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut account = read(&tx, user)?.ok_or_else(missing)?;
    let index = account
        .keys
        .iter()
        .position(|key| key["id"] == id)
        .ok_or_else(missing)?;
    if account.keys.len() == 1 && !account.other_login {
        return Err(ApiError::conflict("Cannot remove your only sign-in method"));
    }
    let removed = account.keys.remove(index);
    save(&tx, user, account)?;
    tx.commit()?;
    Ok(removed)
}

pub(super) fn advance(
    db: &mut Connection,
    user: i64,
    previous: &Value,
    proof: Verified,
) -> ApiResult<bool> {
    // Recheck both account status and this credential under a write lock.
    // Parallel changes to unrelated credentials remain intact.
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Some(mut account) = read(&tx, user)? else {
        return Ok(false);
    };
    let Some(key) = account.keys.iter_mut().find(|k| **k == *previous) else {
        return Ok(false);
    };
    key["counter"] = json!(proof.counter);
    key["backupEligible"] = json!(proof.backup_eligible);
    key["backupState"] = json!(proof.backup_state);
    save(&tx, user, account)?;
    tx.commit()?;
    Ok(true)
}
