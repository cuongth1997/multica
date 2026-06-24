package util

import (
	"log/slog"
	"os"
	"strings"
)

// IsProductionEnv reports whether APP_ENV is set to "production" (case-insensitive).
func IsProductionEnv() bool {
	return strings.EqualFold(strings.TrimSpace(os.Getenv("APP_ENV")), "production")
}

// RequireEnv returns the trimmed value of the named environment variable, or
// logs an error and exits the process if it is unset. Use this for
// configuration that has no safe default (e.g. DATABASE_URL) so a
// misconfigured deployment fails fast at startup instead of silently
// connecting to the wrong place.
func RequireEnv(name string) string {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		slog.Error(name + " is required but not set")
		os.Exit(1)
	}
	return v
}
