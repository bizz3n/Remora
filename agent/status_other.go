//go:build !windows

package main

// publishStatus is a no-op off Windows: macOS and Linux have no tray icon yet.
func publishStatus(AgentStatus) {}
