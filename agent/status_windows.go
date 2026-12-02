//go:build windows

package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
)

// The agent folder in ProgramData is locked down to SYSTEM and Administrators because it
// holds the machine key. The status file lives in its own subfolder that ordinary users
// may read, so the tray icon (which runs as the signed-in user) can show it.

func statusDir() string  { return filepath.Join(dataDir(), "status") }
func statusPath() string { return filepath.Join(statusDir(), "status.json") }

// prepareStatusDir is run by the service (as SYSTEM) before it starts the helper.
func prepareStatusDir() {
	os.MkdirAll(statusDir(), 0o755)
	// Inherit SYSTEM/Admins full control from the parent, and add read-only for Users.
	exec.Command("icacls", statusDir(), "/grant:r", "*S-1-5-32-545:(OI)(CI)RX").Run()
}

func publishStatus(st AgentStatus) {
	if !inServiceHelper {
		return
	}
	b, err := json.Marshal(st)
	if err != nil {
		return
	}
	tmp := statusPath() + ".tmp"
	if os.WriteFile(tmp, b, 0o644) == nil {
		if os.Rename(tmp, statusPath()) != nil { // the tray may have it open for a moment
			os.WriteFile(statusPath(), b, 0o644)
		}
	}
}

func readStatusFile() (AgentStatus, error) {
	var st AgentStatus
	b, err := os.ReadFile(statusPath())
	if err != nil {
		return st, err
	}
	err = json.Unmarshal(b, &st)
	return st, err
}
