// Command bot is Repaint's Discord bot.
package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/disgoorg/disgo"
	"github.com/disgoorg/disgo/rest"
	"github.com/joho/godotenv"
)

// envFile is only for local runs from the repository root. Variables already set win over it.
const envFile = "applications/bot/.env"

func main() {
	if err := run(); err != nil {
		slog.Error("Repaint failed to start.", slog.Any("err", err))
		os.Exit(1)
	}
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := godotenv.Load(envFile); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("reading %s: %w", envFile, err)
	}

	token := os.Getenv("BOT_TOKEN")
	if token == "" {
		return errors.New("BOT_TOKEN is not set")
	}

	// No gateway is configured yet, so this only uses the REST API.
	client, err := disgo.New(token)
	if err != nil {
		return fmt.Errorf("creating the Discord client: %w", err)
	}
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		client.Close(closeCtx)
	}()

	user, err := client.Rest.GetCurrentUser("", rest.WithCtx(ctx))
	if err != nil {
		return fmt.Errorf("checking the bot token: %w", err)
	}
	slog.Info("Repaint started.", slog.String("user", user.Username), slog.Any("user_id", user.ID))

	<-ctx.Done()
	slog.Info("Repaint is stopping.")
	return nil
}
