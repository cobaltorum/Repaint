-- Ban requests and message reports are now off until a server turns them on. Saved settings already
-- say they're on, so turn them off where no review channel was ever chosen: they never worked there.
UPDATE "Config"
SET "data" = jsonb_set("data", '{ban_requests,enabled}', 'false')
WHERE "data" #> '{ban_requests,enabled}' = 'true'
	AND COALESCE("data" #> '{ban_requests,webhook}', 'null') = 'null';

UPDATE "Config"
SET "data" = jsonb_set("data", '{message_reports,enabled}', 'false')
WHERE "data" #> '{message_reports,enabled}' = 'true'
	AND COALESCE("data" #> '{message_reports,webhook}', 'null') = 'null';
