# Security

Repaint handles moderation data, message content and Discord credentials, so we take security reports seriously.

## Reporting a vulnerability

Please **don't open a public issue** for security problems. Report them privately through [GitHub's private vulnerability reporting](https://github.com/cobaltorum/Repaint/security/advisories/new) instead.

A good report includes:

- what the problem is and which part of the repo it's in
- how to reproduce it, or a proof of concept
- what an attacker could do with it

We'll confirm we got it, keep you updated while we fix it, and credit you in the advisory if you'd like.

## Supported versions

Only the latest [release](https://github.com/cobaltorum/Repaint/releases) gets security fixes. They land on `main` first, so check that the problem still happens there before reporting.

## Running Repaint safely

If you self-host, the main things to get right:

- **Keep Redis private.** Redis carries Discord data and the calls between services, and the bot trusts the calls it receives there to name the acting user. Give each service its own ACL user, and give the Plugin API one limited to the plugin channels. See [`repaint/api`](repaint/api/README.md).
- **Use a read-only database role for the transcript viewer**, limited to the transcript tables.
- **Treat transcript links like passwords.** Anyone with the full link can read that transcript until it expires.
- **Never commit filled-in `.env` files** or `repaint.config.yml`.
- **Put web apps behind HTTPS.** That means the dashboard, the website (which serves transcripts) and the Plugin API.

[ARCHITECTURE.md](ARCHITECTURE.md#trust-boundaries) goes into how these boundaries fit together.
