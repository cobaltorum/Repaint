<div align="center">
	<br />
	<p>
		<a href="https://paint.blue"><img src="repaint/website/public/branding/repaint.svg" width="140" alt="Repaint" /></a>
	</p>
	<h1>Repaint</h1>
	<p><b>Servers get messy. Repaint yours.</b></p>
	<p>
		<a href="https://paint.blue">Website</a>
		·
		<a href="https://dashboard.paint.blue">Dashboard</a>
		·
		<a href="https://paint.blue/docs">Docs</a>
		·
		<a href="https://github.com/cobaltorum/Repaint/releases">Releases</a>
		·
		<a href="DEVELOPMENT.md">Developing</a>
		·
		<a href="CONTRIBUTING.md">Contributing</a>
	</p>
</div>

Repaint is a free, open-source moderation bot for Discord. It reads words people disguise to slip past filters, recognizes banned members who come back on new accounts, and runs commands you build yourself. Nearly everything it says can be rewritten from the dashboard, automod runs in a dedicated Rust engine, and purged messages turn into encrypted transcripts that only people with the link can read.

This repository holds all of it: the bot, the services around it, the dashboard, the website, and the shared packages they're built from. Each [release](https://github.com/cobaltorum/Repaint/releases) lists what changed and what to do when you update.

To run it yourself or work on it, start with [DEVELOPMENT.md](DEVELOPMENT.md). [ARCHITECTURE.md](ARCHITECTURE.md) explains how the services fit together, and [SECURITY.md](SECURITY.md) covers reporting a vulnerability.

## License

Repaint is licensed under the [GNU Affero General Public License v3.0](LICENSE). If you run a modified version as a public service, you need to share your changes.
