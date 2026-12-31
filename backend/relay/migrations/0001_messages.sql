-- Messages are split by the day they were sent, which their ID says, so a day that has expired is
-- dropped whole.
CREATE TABLE messages (
    id bigint PRIMARY KEY,
    guild_id bigint NOT NULL,
    author_id bigint NOT NULL,
    channel_id bigint NOT NULL,
    sticker_id bigint,
    reference_id bigint,
    author_bot boolean NOT NULL,
    deleted boolean NOT NULL,
    -- 1 when the embeds and components are as Discord sent them, 0 when they're the bot's own form.
    format smallint NOT NULL,
    -- What it counts for in its server's storage, in bytes.
    size integer NOT NULL,
    attachment_urls text NOT NULL,
    embeds text NOT NULL,
    components text NOT NULL,
    content text
) PARTITION BY RANGE (id);

CREATE INDEX messages_by_author ON messages (author_id, id);
CREATE INDEX messages_by_channel_author ON messages (channel_id, author_id, id) WHERE NOT deleted;
CREATE INDEX messages_by_channel ON messages (channel_id, id) WHERE NOT deleted;
CREATE INDEX messages_by_guild ON messages (guild_id, id);

CREATE TABLE guild_usage (
    guild_id bigint PRIMARY KEY,
    bytes bigint NOT NULL
);

-- Why a server's message may be missing. Times are in milliseconds.
CREATE TABLE guild_storage_events (
    guild_id bigint PRIMARY KEY,
    cleanup_cutoff bigint,
    full_since bigint,
    full_until bigint
);

-- The last stream entry each shard's saved messages cover.
CREATE TABLE stream_positions (
    shard_id integer PRIMARY KEY,
    stream_id text NOT NULL
);
