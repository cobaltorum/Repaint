-- Punishment commands are now on by default, but only for new servers. Until now they were off unless
-- a server turned them on, so save that as each existing server's choice. A command's other settings
-- stay, and so does any choice a server already made.
UPDATE "Config"
SET "data" = "data" || jsonb_build_object(
	'commands',
	COALESCE("data" -> 'commands', '{}') || jsonb_build_object(
		'overrides',
		COALESCE("data" #> '{commands,overrides}', '{}') || COALESCE(
			(
				SELECT jsonb_object_agg(
					"name",
					COALESCE("data" #> ARRAY['commands', 'overrides', "name"], '{}') || '{"enabled": false}'
				)
				FROM unnest(ARRAY[
					'warn', 'mute', 'unmute', 'kick', 'ban', 'unban',
					'masswarn', 'massmute', 'massunmute', 'masskick', 'massban', 'massunban',
					'list-infractions', 'inspect-infraction', 'update-infraction-reason',
					'update-infraction-expiration', 'delete-infraction', 'clear-infractions', 'evidence',
					'Punish Author', 'Add as Evidence', 'Punish', 'View Infractions'
				]) AS "name"
				WHERE "data" #> ARRAY['commands', 'overrides', "name", 'enabled'] IS NULL
			),
			'{}'
		)
	)
);
