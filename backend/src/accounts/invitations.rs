use super::*;
use chrono::{Duration, SecondsFormat, Utc};

struct Invitation {
    token: String,
    expires: String,
    emailed: bool,
}

impl Invitation {
    async fn deliver(app: &App, email: &str, inviter: &User) -> ApiResult<Self> {
        let token = crate::random_hex(32);
        let emailed = email::enabled(app);
        let inviter_name = inviter
            .name
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("Administrator");
        if emailed && !email::send_invitation(app, email, &token, inviter_name).await {
            // A failed delivery must leave the old invitation usable.
            return Err(ApiError::internal(
                "Failed to send invitation email. Please check your SMTP configuration and try again.",
            ));
        }
        let expires = (Utc::now() + Duration::days(7)).to_rfc3339_opts(SecondsFormat::Millis, true);
        Ok(Self {
            token,
            expires,
            emailed,
        })
    }

    fn response(&self, app: &App) -> Value {
        let mut response =
            json!({"success":true,"emailSent":self.emailed,"emailEnabled":self.emailed});
        if !self.emailed {
            response["inviteUrl"] = json!(email::invitation_url(app, &self.token));
        }
        response
    }

    fn insert(&self, db: &Connection, email: &str, role: &str) -> ApiResult<i64> {
        let inserted = db.execute(
            "INSERT INTO users (email,role,status,invite_token,invite_expires_at,auth_methods,email_verified)
             VALUES (?1,?2,'invited',?3,?4,'[]',0) ON CONFLICT(email) DO NOTHING",
            params![email,role,self.token,self.expires]
        )?;
        if inserted != 1 {
            return Err(ApiError::bad("User already exists"));
        }
        Ok(db.last_insert_rowid())
    }

    fn replace(&self, db: &Connection, id: i64, previous: &Pending) -> ApiResult<()> {
        // Compare with the token and recipient from before the SMTP await. A
        // concurrent acceptance or another resend must never resurrect a link.
        if db.execute(
            "UPDATE users SET invite_token=?1, invite_expires_at=?2, status='invited', updated_at=CURRENT_TIMESTAMP
             WHERE id=?3 AND email=?4 AND invite_token IS ?5
               AND status IN ('invited','invite_expired') AND is_active=1",
            params![self.token,self.expires,id,previous.email,previous.token]
        )? != 1 {
            return Err(ApiError::conflict("Invitation is no longer pending"));
        }
        Ok(())
    }
}

struct Pending {
    email: String,
    token: Option<String>,
    valid: bool,
}

fn pending(db: &Connection, id: i64, error: &'static str) -> ApiResult<Pending> {
    let (status, invitation) = db
        .query_row(
            "SELECT status, email, invite_token,
                COALESCE(julianday(invite_expires_at)>julianday('now'),0) AND status='invited'
        FROM users WHERE id=?1 AND is_active=1",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    Pending {
                        email: r.get(1)?,
                        token: r.get(2)?,
                        valid: r.get(3)?,
                    },
                ))
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("User not found"))?;
    if !matches!(status.as_str(), "invited" | "invite_expired") {
        return Err(ApiError::bad(error));
    }
    Ok(invitation)
}

pub(super) async fn create(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Json(input): Json<Value>,
) -> Reply {
    let actor = session.admin()?;
    let email = email_field(&input)?;
    let role = match &input["role"] {
        Value::Null => "viewer",
        Value::String(role) if valid_role(role) => role.as_str(),
        _ => return Err(ApiError::bad("Invalid role")),
    };
    if app.db()?.query_row(
        "SELECT EXISTS(SELECT 1 FROM users WHERE email=?1)",
        [email],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(ApiError::bad("User already exists"));
    }
    let invite = Invitation::deliver(&app, email, actor).await?;
    let id = admin_write(&mut app.db()?, actor.id, |db| {
        invite.insert(db, email, role)
    })?;
    let mut data = invite.response(&app);
    data["user"] = json!({
        "id":id,"email":email,"role":role,"status":"invited","invite_token":invite.token
    });
    announce(
        &app,
        "userInvited",
        json!({"inviterName":actor_name(actor),"userEmail":email}),
    );
    Ok(Json(data))
}

pub(super) async fn resend(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(raw): Path<String>,
) -> Reply {
    let actor = session.admin()?;
    let id = user_id(&raw)?;
    let user = pending(&app.db()?, id, "User has already completed signup")?;
    if !valid_email(&user.email) {
        return Err(ApiError::bad("A valid email is required"));
    }
    let invite = Invitation::deliver(&app, &user.email, actor).await?;
    admin_write(&mut app.db()?, actor.id, |db| invite.replace(db, id, &user))?;
    Ok(Json(invite.response(&app)))
}

pub(super) async fn link(
    State(app): State<App>,
    Extension(session): Extension<Session>,
    Path(raw): Path<String>,
) -> Reply {
    session.admin()?;
    let user = pending(&app.db()?, user_id(&raw)?, "User has no pending invitation")?;
    let token = user
        .token
        .filter(|t| user.valid && valid_token(t))
        .ok_or_else(|| ApiError::bad("Resend this invitation to generate a valid link"))?;
    Ok(Json(
        json!({"inviteUrl":email::invitation_url(&app,&token)}),
    ))
}

struct Recipient {
    id: i64,
    email: String,
    role: String,
}

fn recipient(db: &Connection, token: &str) -> ApiResult<Recipient> {
    let invalid = || ApiError::not_found("Invalid invitation link");
    if !valid_token(token) {
        return Err(invalid());
    }
    let (user, valid) = db
        .query_row(
            "SELECT id,email,role,julianday(invite_expires_at)>julianday('now') FROM users
         WHERE invite_token=?1 AND is_active=1 AND status='invited'
           AND julianday(invite_expires_at) IS NOT NULL",
            [token],
            |r| {
                Ok((
                    Recipient {
                        id: r.get(0)?,
                        email: r.get(1)?,
                        role: r.get(2)?,
                    },
                    r.get::<_, bool>(3)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(invalid)?;
    if !valid {
        return Err(ApiError::bad("Invitation has expired"));
    }
    Ok(user)
}

pub(super) async fn validate(State(app): State<App>, Path(token): Path<String>) -> Reply {
    let user = recipient(&app.db()?, &token)?;
    Ok(Json(
        json!({"valid":true,"email":user.email,"role":user.role}),
    ))
}

fn accept(db: &Connection, id: i64, token: &str, name: &str, hash: &str) -> ApiResult<Value> {
    // Consume the invitation in the same statement as setting credentials.
    // The initial validation ran before bcrypt and is no longer authoritative.
    db.query_row(
        r#"UPDATE users
           SET name=?1, password_hash=?2, status='active', auth_methods='["credentials"]',
               invite_token=NULL, invite_expires_at=NULL, email_verified=1, updated_at=CURRENT_TIMESTAMP
           WHERE id=?3 AND status='invited' AND is_active=1 AND invite_token=?4
             AND julianday(invite_expires_at)>julianday('now')
           RETURNING id,email,name,role"#,
        params![name,hash,id,token], crate::row_json
    ).optional()?.ok_or_else(|| ApiError::conflict("Invitation is no longer pending"))
}

pub(super) async fn complete(
    State(app): State<App>,
    Path(token): Path<String>,
    Json(input): Json<Value>,
) -> Reply {
    let missing = || ApiError::bad("Name and password are required");
    let name = input["name"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 200)
        .ok_or_else(missing)?
        .trim();
    let password = input["password"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(missing)?;
    auth::validate_password(password)?;
    let id = recipient(&app.db()?, &token)?.id;
    let hash = auth::hash_password(password).await?;
    let user = accept(&app.db()?, id, &token, name, &hash)?;
    announce(
        &app,
        "userAcceptedInvite",
        json!({"userName":user["name"],"userEmail":user["email"]}),
    );
    Ok(Json(json!({"success":true,"user":user})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::tests::database;

    #[test]
    fn signup_consumes_only_the_latest_invitation_and_cannot_be_replayed() {
        let db = database();
        let new_invite = || Invitation {
            token: crate::random_hex(32),
            expires: (Utc::now() + Duration::days(7)).to_rfc3339(),
            emailed: false,
        };
        let original = new_invite();
        let id = original
            .insert(&db, "invite@example.test", "manager")
            .unwrap();
        assert!(
            original
                .insert(&db, "invite@example.test", "admin")
                .is_err()
        );
        let previous = pending(&db, id, "invalid").unwrap();
        assert!(previous.valid);
        let replacement = new_invite();
        replacement.replace(&db, id, &previous).unwrap();
        assert!(recipient(&db, &original.token).is_err());
        assert!(accept(&db, id, &original.token, "A", "old").is_err());
        assert!(original.replace(&db, id, &previous).is_err());
        let accepted = accept(&db, id, &replacement.token, "Recipient", "hash").unwrap();
        assert_eq!(
            accepted,
            json!({"id":id,"email":"invite@example.test","role":"manager","name":"Recipient"})
        );
        assert!(accept(&db, id, &replacement.token, "A", "replay").is_err());
        assert!(pending(&db, id, "already active").is_err());
        assert!(recipient(&db, &replacement.token).is_err());
        assert!(db.query_row("SELECT email_verified=1 AND auth_methods='[\"credentials\"]' AND password_hash='hash'
            AND invite_token IS NULL AND invite_expires_at IS NULL FROM users WHERE id=?1",
            [id],|r|r.get::<_,bool>(0)).unwrap());
    }

    #[test]
    fn disabled_and_expired_accounts_cannot_finish_enrollment() {
        let db = database();
        let invite = Invitation {
            token: crate::random_hex(32),
            expires: "2001-02-03T12:00:00.000Z".into(),
            emailed: false,
        };
        let id = invite.insert(&db, "old@example.test", "viewer").unwrap();
        assert!(recipient(&db, &invite.token).is_err());
        assert!(!pending(&db, id, "no link").unwrap().valid);
        assert!(accept(&db, id, &invite.token, "Name", "hash").is_err());
        db.execute(
            "UPDATE users SET invite_expires_at=datetime('now','+1 day'),is_active=0 WHERE id=?1",
            [id],
        )
        .unwrap();
        assert!(recipient(&db, &invite.token).is_err());
        assert!(accept(&db, id, &invite.token, "Name", "hash").is_err());
    }
}
