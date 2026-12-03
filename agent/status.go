package main

import (
	"net/url"
	"sync"
	"time"
)

// AgentStatus is what the unattended agent reports about itself to the local machine.
// On Windows the service helper writes it to a file that the per-user tray icon reads
// (see status_windows.go and tray_windows.go); elsewhere it is only kept in memory.
type AgentStatus struct {
	State   string   `json:"state"`           // "connecting", "connected", "offline", "error"
	Server  string   `json:"server"`          // server host name
	Since   int64    `json:"since"`           // unix ms when State last changed
	Updated int64    `json:"updated"`         // unix ms of the last write (heartbeat)
	Error   string   `json:"error,omitempty"` // last connection error, if any
	Viewers []string `json:"viewers"`         // technicians currently viewing
	Version string   `json:"version"`         // agent version
	// ChatPipe is the named pipe the tray icon connects to for chat (Windows). Only the
	// helper can write this file, so the tray can trust the name.
	ChatPipe string `json:"chatPipe,omitempty"`
}

var (
	statusMu  sync.Mutex
	curStatus = AgentStatus{State: "connecting", Viewers: []string{}, Version: version}
	statusHB  sync.Once

	statusSink = publishStatus // replaced in tests
)

func serverHost(server string) string {
	if u, err := url.Parse(server); err == nil && u.Host != "" {
		return u.Hostname()
	}
	return server
}

// setStatus updates the reported state. An empty errText keeps no error.
func setStatus(state, server, errText string) {
	statusMu.Lock()
	if state != curStatus.State {
		curStatus.Since = time.Now().UnixMilli()
	}
	curStatus.State, curStatus.Error = state, errText
	if server != "" {
		curStatus.Server = serverHost(server)
	}
	if state != "connected" {
		curStatus.Viewers = []string{}
	}
	statusMu.Unlock()
	flushStatus()
	statusHB.Do(func() {
		go func() { // heartbeat: lets the tray tell "agent stopped" from "nothing changed"
			for range time.Tick(15 * time.Second) {
				flushStatus()
			}
		}()
	})
}

func setStatusViewers(names []string) {
	statusMu.Lock()
	curStatus.Viewers = append([]string{}, names...)
	statusMu.Unlock()
	flushStatus()
}

func setStatusChatPipe(name string) {
	statusMu.Lock()
	curStatus.ChatPipe = name
	statusMu.Unlock()
	flushStatus()
}

func flushStatus() {
	statusMu.Lock()
	curStatus.Updated = time.Now().UnixMilli()
	st := curStatus
	st.Viewers = append([]string{}, curStatus.Viewers...)
	statusMu.Unlock()
	statusSink(st)
}

func statusState() string {
	statusMu.Lock()
	defer statusMu.Unlock()
	return curStatus.State
}
