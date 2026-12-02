//go:build !windows

package main

import "errors"

// macOS and Linux agents run as the signed-in user from a root-owned folder, so they can't
// replace themselves yet; they are updated by re-running the install command.
func canAutoUpdate() bool       { return false }
func updateStagingPath() string { return "" }
func applyUpdate(string) error {
	return errors.New("auto-update is not supported on this platform yet")
}
func restartAfterUpdate()        {}
func restartServiceAfterUpdate() {}
