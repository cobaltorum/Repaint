import { authenticatorLink, createSecret } from "../src/server/Totp";

/**
 * Makes an authenticator secret for a new developer. It prints the line to add to
 * DEVPANEL_TOTP_SECRETS, and a link to add the secret to an authenticator app. The secret is never
 * written anywhere by this script: copy it into the server's environment yourself, then clear the
 * terminal.
 *
 * Usage: bun run totp <discord user id> [label]
 */
function main(): void {
	const [userId, label = userId] = process.argv.slice(2);

	if (!userId || !/^\d{17,20}$/.test(userId)) {
		console.error("Usage: bun run totp <discord user id> [label]");
		process.exit(1);
	}

	const secret = createSecret();

	console.log("Add this entry to DEVPANEL_TOTP_SECRETS (comma-separated with any others):\n");
	console.log(`  ${userId}:${secret}\n`);
	console.log("Then add the secret to your authenticator app, by key or from this link:\n");
	console.log(`  ${authenticatorLink(secret, label ?? userId)}\n`);
	console.log("Add the user ID to DEVPANEL_DEVELOPERS too, then restart the panel.");
}

main();
