package main

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// Chat between technicians and the person at this computer.
//
// The server sends {type:"chat", from, text, ts}; the platform's chatShow puts it in front
// of the user (a chat window on Windows, a dialog with a reply box on macOS and Linux).
// Whatever the user types back goes to the server as {type:"chat", text}. If the message
// can't be shown (nobody signed in, no way to display it) the agent answers with
// {type:"chat-undelivered", reason} so the technician knows.

const chatMaxLen = 2000

var (
	chatMu      sync.Mutex
	chatSess    *session // connection replies go out on (nil while offline)
	chatViewers []string // technicians viewing right now
)

func chatAttach(s *session) {
	chatMu.Lock()
	chatSess = s
	chatMu.Unlock()
}

func chatDetach(s *session) {
	chatMu.Lock()
	if chatSess == s {
		chatSess = nil
		chatViewers = nil
	}
	chatMu.Unlock()
	chatSetTechs(nil)
}

// chatFromServer handles a chat message a technician sent.
func (s *session) chatFromServer(m map[string]any) {
	from, _ := m["from"].(string)
	text, _ := m["text"].(string)
	ts, _ := m["ts"].(float64)
	text = cleanChatText(text)
	if text == "" {
		return
	}
	if from == "" {
		from = "Technician"
	}
	t := time.Now()
	if ts > 0 {
		t = time.UnixMilli(int64(ts))
	}
	go func() {
		if err := chatShow(from, text, t); err != nil {
			s.send(map[string]any{"type": "chat-undelivered", "reason": err.Error()})
		}
	}()
}

func chatViewersChanged(names []string) {
	chatMu.Lock()
	chatViewers = append([]string{}, names...)
	chatMu.Unlock()
	chatSetTechs(names)
}

// chatTechs returns the technicians currently connected.
func chatTechs() []string {
	chatMu.Lock()
	defer chatMu.Unlock()
	return append([]string{}, chatViewers...)
}

var errChatOffline = errors.New("not connected to the support server right now")

// chatSendReply sends what the user typed to the technicians.
func chatSendReply(text string) error {
	text = cleanChatText(text)
	if text == "" {
		return nil
	}
	chatMu.Lock()
	s := chatSess
	chatMu.Unlock()
	if s == nil {
		return errChatOffline
	}
	if err := s.send(map[string]any{"type": "chat", "text": text}); err != nil {
		return fmt.Errorf("could not send: %w", err)
	}
	return nil
}

// cleanChatText trims the text, drops control characters other than line breaks and tabs,
// and caps the length.
func cleanChatText(s string) string {
	s = strings.ToValidUTF8(s, "")
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.Map(func(r rune) rune {
		if r == '\n' || r == '\t' {
			return r
		}
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r < 0xa0) {
			return -1
		}
		return r
	}, s)
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) > chatMaxLen {
		s = string([]rune(s)[:chatMaxLen])
	}
	return s
}

// chatQueue shows messages one dialog at a time (macOS and Linux, where a dialog can't be
// updated once it is open). Messages that arrive while a dialog is open are combined into
// the next one.
type chatQueue struct {
	mu      sync.Mutex
	pending []string
	busy    bool
	show    func(text string) // blocks while the dialog is open
}

func (q *chatQueue) add(from, text string, t time.Time) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.pending = append(q.pending, fmt.Sprintf("%s (%s):\n%s", from, t.Format("3:04 PM"), text))
	if q.busy {
		return
	}
	q.busy = true
	go func() {
		for {
			q.mu.Lock()
			if len(q.pending) == 0 {
				q.busy = false
				q.mu.Unlock()
				return
			}
			msg := strings.Join(q.pending, "\n\n")
			q.pending = nil
			q.mu.Unlock()
			q.show(msg)
		}
	}()
}
