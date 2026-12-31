use diesel::{BoolExpressionMethods, ExpressionMethods, QueryDsl, QueryResult};
use diesel_async::{AsyncPgConnection, RunQueryDsl};
use jiff::Timestamp;
use repaint_database::tables::{limit_override, tier_grant};

/// Gets the plan of each grant that counts, and when it ends.
pub async fn active_grants(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    now: Timestamp,
) -> QueryResult<Vec<(i32, Option<Timestamp>)>> {
    use tier_grant::{expires_at, revoked_at, tier};

    tier_grant::table
        .filter(tier_grant::guild_id.eq(guild_id))
        .filter(revoked_at.is_null())
        .filter(expires_at.is_null().or(expires_at.gt(now)))
        .select((tier, expires_at))
        .load(connection)
        .await
}

/// Gets the limit and value of each override that counts, and when it ends.
pub async fn active_overrides(
    connection: &mut AsyncPgConnection,
    guild_id: &str,
    now: Timestamp,
) -> QueryResult<Vec<(String, f64, Option<Timestamp>)>> {
    use limit_override::{expires_at, key, revoked_at, value};

    limit_override::table
        .filter(limit_override::guild_id.eq(guild_id))
        .filter(revoked_at.is_null())
        .filter(expires_at.is_null().or(expires_at.gt(now)))
        .select((key, value, expires_at))
        .load(connection)
        .await
}
