//go:build linux

package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strings"
	"time"
)

// On Linux each technician message opens a zenity or kdialog box with a reply field.
// Without either, a desktop notification is shown (no reply possible).
var linuxChat = &chatQueue{show: func(msg string) {
	fmt.Printf("\n>> Message from your technician\n%s\n", msg)
	var cmd *exec.Cmd
	switch {
	case have("zenity"):
		cmd = exec.Command("zenity", "--entry", "--title=Remora: message from your technician",
			"--text="+msg, "--ok-label=Reply", "--cancel-label=Close")
	case have("kdialog"):
		cmd = exec.Command("kdialog", "--title", "Remora: message from your technician", "--inputbox", msg+"\n\nReply:", "")
	case have("notify-send"):
		exec.Command("notify-send", "Remora: message from your technician", msg).Run()
		return
	default:
		return
	}
	out, err := cmd.Output()
	if err != nil {
		return
	}
	if reply := strings.TrimSpace(string(out)); reply != "" {
		if err := chatSendReply(reply); err != nil {
			log.Println("chat reply:", err)
			guiMessage("Your reply could not be sent: " + err.Error())
		}
	}
}}

func chatShow(from, text string, t time.Time) error {
	if os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
		fmt.Printf("\n>> Message from %s: %s\n", from, text)
		return errors.New("this computer has no desktop session to show the message on")
	}
	if !have("zenity") && !have("kdialog") && !have("notify-send") {
		fmt.Printf("\n>> Message from %s: %s\n", from, text)
		return errors.New("this computer has no zenity, kdialog or notify-send to show messages with")
	}
	linuxChat.add(from, text, t)
	return nil
}

func chatSetTechs(names []string) {}
