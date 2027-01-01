//! Which plan a server is on, from what it was granted.

use jiff::Timestamp;
use repaint_config::tiers::{ServerLimits, Tier};
use repaint_database::{Database, Error};

/// A server's plan, and what it's allowed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub tier: Tier,
    /// The plan's limits, raised by the server's overrides.
    pub limits: ServerLimits,
    /// When the first grant or override ends, if any does.
    pub valid_until: Option<Timestamp>,
}

impl Plan {
    /// Loads a server's plan: the highest it was granted that hasn't ended or been revoked.
    pub async fn load(database: &Database, guild_id: &str) -> Result<Self, Error> {
        let now = Timestamp::now();
        let mut connection = database.get().await?;
        let grants = queries::active_grants(&mut connection, guild_id, now).await?;
        let overrides = queries::active_overrides(&mut connection, guild_id, now).await?;

        let tier = grants
            .iter()
            .map(|(tier, _)| known_tier(*tier))
            .max()
            .unwrap_or_default();
        let ends = grants.iter().map(|(_, ends)| *ends);
        let ends = ends.chain(overrides.iter().map(|(_, _, ends)| *ends));
        let valid_until = ends.flatten().min();
        let overrides = overrides
            .iter()
            .map(|(key, value, _)| (key.as_str(), *value as i64));

        Ok(Self {
            tier,
            limits: ServerLimits::new(tier, overrides),
            valid_until,
        })
    }

    pub fn is_current(&self) -> bool {
        self.valid_until.is_none_or(|ends| Timestamp::now() < ends)
    }
}

/// Reads a stored plan. One this version doesn't know counts as the highest it does.
pub fn known_tier(id: i32) -> Tier {
    if id < 0 {
        return Tier::default();
    }
    let highest = Tier::ALL[Tier::ALL.len() - 1];
    Tier::from_id(id.into()).unwrap_or(highest)
}

pub mod queries {
    use diesel::{BoolExpressionMethods, CombineDsl, ExpressionMethods, QueryDsl, QueryResult};
    use diesel_async::{AsyncPgConnection, RunQueryDsl};
    use jiff::Timestamp;
    use repaint_config::tiers::{Limit, Tier};
    use repaint_database::tables::{limit_override, tier_grant};

    /// Finds the servers that are allowed more of something than a plan allows: those on a higher
    /// one, and those with an override.
    pub async fn guilds_allowed_more(
        connection: &mut AsyncPgConnection,
        limit: Limit,
        tier: Tier,
    ) -> QueryResult<Vec<String>> {
        let now = Timestamp::now();
        let granted = tier_grant::table
            .filter(tier_grant::tier.gt(i32::from(tier.id())))
            .filter(tier_grant::revoked_at.is_null())
            .filter(
                tier_grant::expires_at
                    .is_null()
                    .or(tier_grant::expires_at.gt(now)),
            )
            .select(tier_grant::guild_id);

        let raised = limit_override::table
            .filter(limit_override::key.eq(limit.key()))
            .filter(limit_override::value.gt(limit.on(tier) as f64))
            .filter(limit_override::revoked_at.is_null())
            .filter(
                limit_override::expires_at
                    .is_null()
                    .or(limit_override::expires_at.gt(now)),
            )
            .select(limit_override::guild_id);

        granted.union(raised).load(connection).await
    }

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
}
