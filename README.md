# Repaint

The Go port of Repaint's Discord bot. It behaves the same as the TypeScript version; only the code inside is different.

## Layout

```text
applications/    Programs that run, one folder each
└── bot/         The Discord bot
packages/        Code shared by more than one application (added when first needed)
```

It's one Go module, so an application imports a shared package as `github.com/cobaltorum/repaint-go/packages/<name>`. Code only one application uses stays in that application's folder.

## Running the bot

You need the Go version in [go.mod](go.mod) or newer. From the repository root:

```sh
cp applications/bot/.env.example applications/bot/.env   # then fill it in
go run ./applications/bot
```

## Commands

```sh
go build -o dist/ ./applications/...    # build every application
go test ./...
go run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.16.0 run    # lint and check formatting
go run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.16.0 fmt    # format
```
