//go:build darwin

package main

import (
	"fmt"
	"log"
	"os/exec"
	"strings"
	"time"
)

// On macOS each technician message opens a dialog with a reply box.
var macChat = &chatQueue{show: func(msg string) {
	fmt.Printf("\n>> Message from your technician\n%s\n", msg)
	script := fmt.Sprintf(`set r to display dialog %s with title "Remora: message from your technician" default answer "" buttons {"Close", "Reply"} default button "Reply" cancel button "Close" with icon note
return text returned of r`, asQuote(msg))
	out, err := exec.Command("osascript", "-e", script).Output()
	if err != nil { // Close, or no GUI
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
	macChat.add(from, text, t)
	return nil
}

func chatSetTechs(names []string) {}
