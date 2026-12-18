<div align="center">
	<a href="../../README.md"><img src="../../repaint/website/public/branding/repaint.svg" width="72" alt="Repaint" /></a>
	<h1>v1 migrator</h1>
	<p>
		Part of <a href="../../README.md">Repaint</a>
		·
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
	</p>
</div>

Copies every server from v1 (Rhenium) to Repaint (`@repaint/v1-migrator`): its settings, highlights, quick actions, running temporary bans, and command permissions. It's a one-time job for the day Repaint takes over v1's bot account, and can be deleted afterwards.

It only reads v1's database, and saves each server completely or not at all.

## Running it

1. Stop v1, and stop Repaint. Don't start Repaint with v1's token yet: it deletes v1's commands, and Discord deletes their permissions with them.
2. Run the migrator with the variables in [`.env.example`](.env.example). Without `MIGRATE_WRITE=true` it's a dry run, which saves no servers and only reports.
3. Read the report, then run it again with `MIGRATE_WRITE=true`.
4. If any server failed, run it again until it says `0 failed`. Servers already moved are skipped.
5. Start Repaint with v1's token.

A dry run is also safe earlier, while v1 is still running.

On Railway, make a service with the Dockerfile path `repaint/v1-migrator/Dockerfile` and the restart policy set to never. The image applies Repaint's database migrations first, dry run or not.

To run it from the repository root instead, once Repaint's migrations are applied:

```sh
bun run compile --filter=@repaint/v1-migrator
node --enable-source-maps repaint/v1-migrator/dist/index.js
```

## Locked servers

Servers that had changed who can use a command start locked. Repaint ignores everything in them until someone syncs the permissions on the dashboard's Commands page, because Discord only lets a member set those. They can also choose to start without them. The bot does this in `lib/MigrationLock.ts`.

## Checks

```sh
bun run --cwd repaint/v1-migrator typecheck
bun run --cwd repaint/v1-migrator lint
bun run --cwd repaint/v1-migrator test
```

The database tests need `TEST_DATABASE_URL`, pointed at a throwaway PostgreSQL server. Without it they're skipped.
