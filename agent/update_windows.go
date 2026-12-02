//go:build windows

package main

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

// On Windows the session helper (SYSTEM) downloads and swaps the executable, then asks the
// service to restart. A running .exe can't be overwritten but can be renamed, so the swap
// is: remora-agent.exe -> remora-agent.old.exe, remora-agent.new.exe -> remora-agent.exe.
// A separate "restart-service" process (the new build) restarts the service, and if the
// new build doesn't stay running it puts the old one back.

func installedExe() string      { return filepath.Join(installDir(), "remora-agent.exe") }
func oldExe() string            { return filepath.Join(installDir(), "remora-agent.old.exe") }
func updateStagingPath() string { return filepath.Join(installDir(), "remora-agent.new.exe") }

func canAutoUpdate() bool { return inServiceHelper }

func applyUpdate(newPath string) error {
	exe := installedExe()
	os.Remove(oldExe())
	if err := renameRetry(exe, oldExe()); err != nil {
		return fmt.Errorf("move old version aside: %w", err)
	}
	if err := renameRetry(newPath, exe); err != nil {
		renameRetry(oldExe(), exe)
		return fmt.Errorf("put new version in place: %w", err)
	}
	return nil
}

// renameRetry retries for a few seconds, since antivirus often holds a new .exe open
// briefly while it scans it.
func renameRetry(from, to string) (err error) {
	for i := 0; i < 20; i++ {
		if err = os.Rename(from, to); err == nil {
			return nil
		}
		time.Sleep(500 * time.Millisecond)
	}
	return err
}

func restartAfterUpdate() { requestFromService("UPDATED") }

// startServiceRestart is called by the service when the helper reports a new build.
func startServiceRestart() {
	cmd := exec.Command(installedExe(), "restart-service")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP}
	if err := cmd.Start(); err != nil {
		log.Println("update: could not start restart:", err)
		return
	}
	cmd.Process.Release()
}

// restartServiceAfterUpdate runs as its own process: stop the service, start it on the new
// build, and roll back to the previous build if it won't stay running.
func restartServiceAfterUpdate() {
	serviceLog()
	time.Sleep(2 * time.Second) // let the helper finish reporting to the server
	m, err := mgr.Connect()
	if err != nil {
		log.Println("update restart:", err)
		return
	}
	defer m.Disconnect()
	s, err := m.OpenService(serviceName)
	if err != nil {
		log.Println("update restart:", err)
		return
	}
	defer s.Close()
	restart := func() bool {
		s.Control(svc.Stop)
		waitStopped(s)
		time.Sleep(time.Second)
		if err := s.Start(); err != nil {
			log.Println("update restart: start:", err)
			return false
		}
		return staysRunning(s, 20*time.Second)
	}
	if restart() {
		log.Println("update: new build is running")
		os.Remove(oldExe())
		return
	}
	log.Println("update: new build did not stay running; rolling back")
	if _, err := os.Stat(oldExe()); err != nil {
		log.Println("update: no previous build to roll back to")
		return
	}
	s.Control(svc.Stop)
	waitStopped(s)
	bad := filepath.Join(installDir(), "remora-agent.bad.exe")
	os.Remove(bad)
	os.Rename(installedExe(), bad)
	if err := os.Rename(oldExe(), installedExe()); err != nil {
		log.Println("update: rollback failed:", err)
	}
	if err := s.Start(); err != nil {
		log.Println("update: start after rollback:", err)
	}
}

func staysRunning(s *mgr.Service, d time.Duration) bool {
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		st, err := s.Query()
		if err != nil || st.State == svc.Stopped {
			return false
		}
		time.Sleep(time.Second)
	}
	st, err := s.Query()
	return err == nil && st.State == svc.Running
}

// cleanupUpdateFiles removes leftovers from earlier updates (run at install).
func cleanupUpdateFiles() {
	for _, n := range []string{"remora-agent.old.exe", "remora-agent.new.exe", "remora-agent.bad.exe"} {
		os.Remove(filepath.Join(installDir(), n))
	}
}
