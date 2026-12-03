//go:build windows

package main

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

// Chat on Windows.
//
// The installed agent's helper runs as SYSTEM and must not show windows to the user, so
// the chat window lives in the tray icon process, which runs as the signed-in user. The
// two talk over a named pipe that the helper creates:
//
//   - The pipe name is random and only published in the status file, which only SYSTEM
//     can write, so nobody can stand in for the helper by creating the pipe first.
//   - The pipe accepts SYSTEM and signed-in users, and the helper drops any client that
//     isn't in its own session (another user signed in over Remote Desktop, say).
//   - Messages are JSON lines. Helper to tray: {type:"chat",from,text,ts} and
//     {type:"techs",list}. Tray to helper: {type:"chat",text}.
//
// One-time support sessions (and anything else not under the service) run as the user
// already, so they show the window themselves.

const chatPipePrefix = `\\.\pipe\RemoraChat-`

type pipeMsg struct {
	Type string   `json:"type"`
	From string   `json:"from,omitempty"`
	Text string   `json:"text,omitempty"`
	TS   int64    `json:"ts,omitempty"`
	List []string `json:"list,omitempty"`
}

func chatShow(from, text string, t time.Time) error {
	if inServiceHelper {
		// Never print here: the helper's stdout is its request pipe to the service.
		return helperPipe.send(pipeMsg{Type: "chat", From: from, Text: text, TS: t.UnixMilli()})
	}
	fmt.Printf(">> Message from %s: %s\n", from, text) // the support session's console window
	w := localChatWindow()
	if !w.ok() {
		return errors.New("the chat window could not be opened on this computer")
	}
	w.Incoming(from, text, t)
	return nil
}

func chatSetTechs(names []string) {
	if inServiceHelper {
		helperPipe.send(pipeMsg{Type: "techs", List: names})
		return
	}
	if chatWin != nil {
		chatWin.SetTechs(names)
	}
}

var localWinOnce sync.Once

func localChatWindow() *chatWindow {
	localWinOnce.Do(func() {
		newChatWindow(chatSendReply)
		chatWin.SetTechs(chatTechs())
	})
	return chatWin
}

// ---------------- helper side (SYSTEM) ----------------

type chatPipeServer struct {
	mu   sync.Mutex
	conn net.Conn // the tray of the signed-in user, if connected
	wmu  sync.Mutex
}

var helperPipe = &chatPipeServer{}

var errNoTray = errors.New("nobody is signed in to this computer to see the message (or the Remora icon isn't running)")

func (p *chatPipeServer) send(m pipeMsg) error {
	p.mu.Lock()
	c := p.conn
	p.mu.Unlock()
	if c == nil {
		return errNoTray
	}
	b, _ := json.Marshal(m)
	p.wmu.Lock()
	defer p.wmu.Unlock()
	c.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if _, err := c.Write(append(b, '\n')); err != nil {
		c.Close()
		return errNoTray
	}
	return nil
}

// startChatPipe is called once by the session helper.
func startChatPipe() {
	var rnd [16]byte
	rand.Read(rnd[:])
	name := chatPipePrefix + hex.EncodeToString(rnd[:])
	// SYSTEM: full control. Authenticated users: read/write (narrowed to this session below).
	l, err := winio.ListenPipe(name, &winio.PipeConfig{SecurityDescriptor: "D:P(A;;GA;;;SY)(A;;GRGW;;;AU)", InputBufferSize: 64 << 10, OutputBufferSize: 64 << 10})
	if err != nil {
		log.Println("chat pipe:", err)
		return
	}
	setStatusChatPipe(name)
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				log.Println("chat pipe accept:", err)
				time.Sleep(time.Second)
				continue
			}
			if !sameSession(c) {
				log.Println("chat pipe: client from another session refused")
				c.Close()
				continue
			}
			helperPipe.mu.Lock()
			if old := helperPipe.conn; old != nil {
				old.Close()
			}
			helperPipe.conn = c
			helperPipe.mu.Unlock()
			helperPipe.send(pipeMsg{Type: "techs", List: chatTechs()})
			go helperPipe.read(c)
		}
	}()
}

func (p *chatPipeServer) read(c net.Conn) {
	defer func() {
		c.Close()
		p.mu.Lock()
		if p.conn == c {
			p.conn = nil
		}
		p.mu.Unlock()
	}()
	sc := bufio.NewScanner(c)
	sc.Buffer(make([]byte, 64<<10), 64<<10)
	for sc.Scan() {
		var m pipeMsg
		if json.Unmarshal(sc.Bytes(), &m) != nil {
			continue
		}
		if m.Type == "chat" {
			if err := chatSendReply(m.Text); err != nil {
				p.send(pipeMsg{Type: "error", Text: err.Error()})
			}
		}
	}
}

// sameSession reports whether the pipe client runs in the helper's own session.
func sameSession(c net.Conn) bool {
	f, ok := c.(interface{ Fd() uintptr })
	if !ok {
		return false
	}
	var pid, theirs, ours uint32
	if windows.GetNamedPipeClientProcessId(windows.Handle(f.Fd()), &pid) != nil {
		return false
	}
	if windows.ProcessIdToSessionId(pid, &theirs) != nil || windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &ours) != nil {
		return false
	}
	return theirs == ours
}

// ---------------- tray side (signed-in user) ----------------

type chatPipeClient struct {
	mu   sync.Mutex
	conn net.Conn
	wmu  sync.Mutex
}

var trayPipe = &chatPipeClient{}

// startTrayChat creates the (hidden) chat window and keeps a connection to the helper.
// notify is called for each technician message, e.g. to show a balloon.
func startTrayChat(notify func(from, text string)) *chatWindow {
	w := newChatWindow(trayPipe.sendReply)
	w.onNotify = notify
	go func() {
		for {
			st, err := readStatusFile()
			if err == nil && strings.HasPrefix(st.ChatPipe, chatPipePrefix) {
				timeout := 2 * time.Second
				if c, err := winio.DialPipe(st.ChatPipe, &timeout); err == nil {
					trayPipe.mu.Lock()
					trayPipe.conn = c
					trayPipe.mu.Unlock()
					trayPipe.read(c, w)
					trayPipe.mu.Lock()
					trayPipe.conn = nil
					trayPipe.mu.Unlock()
					w.SetTechs(nil)
				}
			}
			time.Sleep(3 * time.Second)
		}
	}()
	return w
}

func (p *chatPipeClient) sendReply(text string) error {
	p.mu.Lock()
	c := p.conn
	p.mu.Unlock()
	if c == nil {
		return errors.New("Remora isn't connected to the support server right now")
	}
	b, _ := json.Marshal(pipeMsg{Type: "chat", Text: text})
	p.wmu.Lock()
	defer p.wmu.Unlock()
	c.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if _, err := c.Write(append(b, '\n')); err != nil {
		c.Close()
		return errors.New("lost the connection to the Remora service")
	}
	return nil
}

func (p *chatPipeClient) read(c net.Conn, w *chatWindow) {
	defer c.Close()
	sc := bufio.NewScanner(c)
	sc.Buffer(make([]byte, 64<<10), 64<<10)
	for sc.Scan() {
		var m pipeMsg
		if json.Unmarshal(sc.Bytes(), &m) != nil {
			continue
		}
		switch m.Type {
		case "chat":
			if text := cleanChatText(m.Text); text != "" {
				t := time.Now()
				if m.TS > 0 {
					t = time.UnixMilli(m.TS)
				}
				w.Incoming(firstNonEmpty(cleanChatText(m.From), "Technician"), text, t)
			}
		case "techs":
			w.SetTechs(m.List)
		case "error":
			w.Note("Not sent: " + m.Text)
		}
	}
}
