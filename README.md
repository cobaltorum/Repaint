# Repaint

A free, open-source moderation bot for Discord.

This branch rebuilds Repaint's backend in Rust. The version that's live is on [`main`](https://github.com/cobaltorum/Repaint/tree/main).

## Layout

| Path            | What's there                                                          |
| --------------- | --------------------------------------------------------------------- |
| `backend/core`  | Commands, moderation, automod, and the dashboard and Plugin APIs      |
| `backend/media` | Attachments saved to R2, and frames read from images and videos       |
| `backend/relay` | The Discord connection, and everything about stored messages          |
| `crates`        | Rust code that more than one program uses                             |
| `frontend`      | The dashboard, website and developer panel, still in TypeScript       |
| `packages`      | TypeScript the frontends share, some of it generated from the crates  |

`crates`, `frontend` and `packages` appear as their first pieces are ported.

## License

[GNU Affero General Public License v3.0](LICENSE). If you run a modified version as a public service, you need to share your changes.
