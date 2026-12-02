//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/user"
)

var inServiceHelper = false

func onDesktop(f func())             { f() }
func requestFromService(line string) {}
func runService()                    { fmt.Println("'service' is only used on Windows") }
func runSessionHelper()              { fmt.Println("'session' is only used on Windows") }
func runTray()                       { fmt.Println("'tray' is only used on Windows") }

func consoleUserName() string {
	if u, err := user.Current(); err == nil {
		return u.Username
	}
	return ""
}

func userHomeDir() string {
	if h, err := os.UserHomeDir(); err == nil {
		return h
	}
	return "/"
}
