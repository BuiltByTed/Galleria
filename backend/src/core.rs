use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use rand::RngCore;
use rusqlite::{Connection, OptionalExtension, Params, Row, types::ValueRef};
use serde_json::{Value, json};
use std::{
    fmt, io,
    path::{Path, PathBuf},
};

pub type ApiResult<T> = Result<T, ApiError>;

/// Only intentional, client-facing messages go in the response body.
/// Never relay SQLite errors, request URLs, secrets or raw provider errors.
#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub body: Value,
}
impl ApiError {
    pub fn json(status: StatusCode, body: Value) -> Self {
        Self { status, body }
    }
    pub fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self::json(status, json!({"error":message.into()}))
    }
    pub fn bad(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, message)
    }
    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, message)
    }
    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, message)
    }
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, message)
    }
    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, message)
    }
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, message)
    }
}
impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}: {}",
            self.status,
            self.body["error"].as_str().unwrap_or("Operation failed")
        )
    }
}
impl std::error::Error for ApiError {}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(self.body)).into_response()
    }
}
macro_rules! internal_error {
    ($($ty:ty => $msg:literal),+) => {$(
        impl From<$ty> for ApiError {
            #[track_caller]
            fn from(_: $ty)->Self{
                tracing::error!(location=%std::panic::Location::caller(),$msg);
                Self::internal($msg)
            }
        }
    )+}
}
internal_error!(
    io::Error=>"File operation failed",
    rusqlite::Error=>"Database operation failed",
    serde_json::Error=>"Invalid stored JSON",
    reqwest::Error=>"Remote service unavailable",
    tokio::task::JoinError=>"Background operation failed",
    anyhow::Error=>"Operation failed"
);

pub fn row_json(r: &Row<'_>) -> rusqlite::Result<Value> {
    let mut object = serde_json::Map::new();
    for (i, name) in r.as_ref().column_names().iter().enumerate() {
        let value = match r.get_ref(i)? {
            ValueRef::Null => Value::Null,
            ValueRef::Text(s) => Value::String(String::from_utf8_lossy(s).into_owned()),
            ValueRef::Integer(n) => Value::from(n),
            ValueRef::Real(n) => Value::from(n),
            ValueRef::Blob(_) => {
                return Err(rusqlite::Error::InvalidColumnType(
                    i,
                    name.to_string(),
                    rusqlite::types::Type::Blob,
                ));
            }
        };
        object.insert(name.to_string(), value);
    }
    Ok(Value::Object(object))
}
pub fn rows(db: &Connection, sql: &str, params: impl Params) -> ApiResult<Vec<Value>> {
    Ok(db
        .prepare(sql)?
        .query_map(params, row_json)?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}
pub fn row(db: &Connection, sql: &str, params: impl Params) -> ApiResult<Option<Value>> {
    Ok(db.query_row(sql, params, row_json).optional()?)
}
pub fn valid_name(name: &str) -> bool {
    !name.trim().is_empty()
        && !matches!(name, "." | "..")
        && name.len() <= 255
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
}
pub fn safe_path(base: &Path, parts: &[&str]) -> ApiResult<PathBuf> {
    let mut path = base.to_path_buf();
    let check = |p: &Path| -> ApiResult<()> {
        match p.symlink_metadata() {
            Ok(m) if m.is_symlink() => Err(ApiError::forbidden("Symbolic links are not allowed")),
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    };
    check(&path)?;
    for part in parts {
        if !valid_name(part) {
            return Err(ApiError::bad("Invalid path component"));
        }
        path.push(part);
        check(&path)?;
    }
    Ok(path)
}
pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}
pub fn encoded(s: &str) -> String {
    use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
    const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'.')
        .remove(b'_')
        .remove(b'~');
    utf8_percent_encode(s, COMPONENT).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn path_components_and_encoding() {
        let tmp = tempfile::tempdir().unwrap();
        for part in ["", " ", ".", "..", "a/b", "a\\b", "/tmp", "path\n"] {
            assert!(safe_path(tmp.path(), &[part]).is_err());
        }
        assert_eq!(encoded("A & café.jpg"), "A%20%26%20caf%C3%A9.jpg");
        #[cfg(unix)]
        {
            let link = tmp.path().join("link");
            std::os::unix::fs::symlink(tmp.path(), &link).unwrap();
            assert!(safe_path(tmp.path(), &["link", "a"]).is_err());
            assert!(safe_path(&link, &["a"]).is_err());
        }
    }
}
