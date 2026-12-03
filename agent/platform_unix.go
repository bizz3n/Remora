//go:build linux || darwin

package main

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

func setupLogFile(name string) {
	home, _ := os.UserHomeDir()
	dir := filepath.Join(home, ".cache", "remora")
	if os.MkdirAll(dir, 0o700) == nil {
		if f, err := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
			log.SetOutput(f)
		}
	}
	// One agent per machine: the machine has a single identity, so the first signed-in
	// user's session wins (same behavior as Windows).
	f, err := os.OpenFile(filepath.Join(os.TempDir(), "remora-agent.lock"), os.O_CREATE|os.O_RDONLY, 0o644)
	if err != nil || syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		log.Println("another agent is already running on this machine")
		os.Exit(0)
	}
	lockFile = f // keep open for the life of the process
}

var lockFile *os.File

func showError(msg string) {
	fmt.Fprintln(os.Stderr, "Remora:", msg)
	guiMessage(msg)
}

func attendedStart(code string) {
	fmt.Printf("Remora remote support\n=======================\nSupport code: %s\nConnecting...\n", code)
}
func attendedConnected() {
	fmt.Println("Connected. Your technician will ask for permission before seeing your screen.")
	fmt.Println("Press Ctrl+C in this window at any time to end the session.")
}
func viewersChanged(names []string) {
	if len(names) == 0 {
		fmt.Println(">> Nobody is viewing your screen right now.")
	} else {
		fmt.Printf(">> Now viewing your screen: %s\n", strings.Join(names, ", "))
	}
}
func attendedEnded() { fmt.Println("The session has ended.") }

func requireRoot() error {
	if os.Geteuid() != 0 {
		return fmt.Errorf("run the install command with sudo")
	}
	return nil
}

// consoleUser returns the user who ran sudo (or is logged in), for starting the agent now.
func consoleUser() string {
	if u := os.Getenv("SUDO_USER"); u != "" && u != "root" {
		return u
	}
	return ""
}

func consentPrompt(tech string) string {
	return fmt.Sprintf("Technician \"%s\" is asking to view and control this computer. Allow the connection?", tech)
}

// askConsentTerminal is the fallback when no dialog tool is available.
func askConsentTerminal(tech string) bool {
	if fi, err := os.Stdin.Stat(); err != nil || fi.Mode()&os.ModeCharDevice == 0 {
		return false
	}
	fmt.Printf("\n%s [y/N]: ", consentPrompt(tech))
	var ans string
	fmt.Scanln(&ans)
	return strings.HasPrefix(strings.ToLower(ans), "y")
}

// agentGroup may read the agent's config (which holds the machine key). The agent runs in the
// signed-in user's desktop session, so that user is added to it at install; other local users
// can't read the key and so can't pretend to be this computer.
const agentGroup = "remora"

// protectConfig makes the config readable only by root and agentGroup, and adds the user who
// ran the installer to the group. If the group can't be set up, it falls back to the old
// world-readable mode so the agent keeps working, and says so.
func protectConfig() {
	path := configPath()
	err := ensureAgentGroup()
	if err == nil {
		err = exec.Command("chown", "root:"+agentGroup, path).Run()
	}
	if err == nil {
		err = os.Chmod(path, 0o640)
	}
	if err != nil {
		os.Chmod(path, 0o644)
		fmt.Println("Warning: could not limit who can read the agent's key:", err)
		return
	}
	if u := consoleUser(); u != "" {
		if err := addToAgentGroup(u); err != nil {
			fmt.Printf("Warning: could not add %s to the %q group: %v\n", u, agentGroup, err)
		}
	}
	fmt.Printf("Only members of the %q group can run the agent. To allow another user who signs in to this computer:\n  %s\n",
		agentGroup, addToGroupHint)
}
