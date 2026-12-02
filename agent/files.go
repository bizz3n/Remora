package main

import (
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

// File transfer between the technician's browser and this computer.
//
// JSON control messages (via the server):
//
//	fs-list   {req, path}             -> fs-list-result {req, path, parent, entries | error}
//	file-get  {id, path}              -> file-meta {id, name, size}, binary chunks, file-done {id}
//	file-put  {id, dir, name, size}   <- binary chunks from the viewer, then file-done {id, path}
//	file-ack  {id, n}                 flow control: receiver confirms n chunks so far
//	file-cancel {id}
//
// Binary chunk: 'F' | id (8 ASCII bytes) | data. At most fileWindow chunks are unacknowledged,
// so a transfer never floods a slow link or starves the screen stream.

const (
	chunkSize  = 48 * 1024
	fileWindow = 6
	idLen      = 8
)

type transfer struct {
	id     string
	f      *os.File
	path   string
	final  string
	size   int64
	done   int64
	recvN  int
	acked  chan int
	cancel chan struct{}
	once   sync.Once
}

type fileManager struct {
	s  *session
	mu sync.Mutex
	tx map[string]*transfer
}

func newFileManager(s *session) *fileManager { return &fileManager{s: s, tx: map[string]*transfer{}} }

func validID(id string) bool {
	if len(id) != idLen {
		return false
	}
	for _, c := range id {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9') {
			return false
		}
	}
	return true
}

type fsEntry struct {
	Name  string `json:"name"`
	Dir   bool   `json:"dir"`
	Size  int64  `json:"size"`
	MTime int64  `json:"mtime"`
}

func (fm *fileManager) list(m map[string]any) {
	req, _ := m["req"].(float64)
	p, _ := m["path"].(string)
	reply := map[string]any{"type": "fs-list-result", "req": req}
	if p == "" {
		p = userHomeDir()
	}
	if p == "/" && runtime.GOOS == "windows" { // drive list
		var entries []fsEntry
		for c := 'A'; c <= 'Z'; c++ {
			d := string(c) + `:\`
			if _, err := os.Stat(d); err == nil {
				entries = append(entries, fsEntry{Name: d, Dir: true})
			}
		}
		reply["path"], reply["parent"], reply["entries"] = "/", "", entries
		fm.s.send(reply)
		return
	}
	p = filepath.Clean(p)
	des, err := os.ReadDir(p)
	if err != nil {
		reply["path"], reply["error"] = p, err.Error()
		fm.s.send(reply)
		return
	}
	entries := make([]fsEntry, 0, len(des))
	for _, d := range des {
		info, err := d.Info()
		if err != nil {
			continue
		}
		isDir := info.IsDir()
		if info.Mode()&os.ModeSymlink != 0 {
			if st, err := os.Stat(filepath.Join(p, d.Name())); err == nil {
				isDir = st.IsDir()
			}
		}
		e := fsEntry{Name: d.Name(), Dir: isDir, MTime: info.ModTime().UnixMilli()}
		if !isDir {
			e.Size = info.Size()
		}
		entries = append(entries, e)
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Dir != entries[j].Dir {
			return entries[i].Dir
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})
	parent := filepath.Dir(p)
	if parent == p {
		parent = ""
		if runtime.GOOS == "windows" {
			parent = "/"
		}
	}
	reply["path"], reply["parent"], reply["entries"] = p, parent, entries
	fm.s.send(reply)
}

func (fm *fileManager) fail(id string, err error) {
	log.Printf("file %s: %v", id, err)
	fm.s.send(map[string]any{"type": "file-error", "id": id, "message": err.Error()})
	fm.remove(id)
}

func (fm *fileManager) remove(id string) {
	fm.mu.Lock()
	t := fm.tx[id]
	delete(fm.tx, id)
	fm.mu.Unlock()
	if t != nil {
		t.once.Do(func() { close(t.cancel) })
		if t.f != nil {
			t.f.Close()
			if t.final != "" && t.done < t.size { // incomplete upload
				os.Remove(t.path)
			}
		}
	}
}

// get streams a file from this computer to the technician.
func (fm *fileManager) get(m map[string]any) {
	id, _ := m["id"].(string)
	p, _ := m["path"].(string)
	if !validID(id) {
		return
	}
	f, err := os.Open(filepath.Clean(p))
	if err != nil {
		fm.s.send(map[string]any{"type": "file-error", "id": id, "message": err.Error()})
		return
	}
	st, err := f.Stat()
	if err != nil || st.IsDir() {
		f.Close()
		fm.s.send(map[string]any{"type": "file-error", "id": id, "message": "not a file"})
		return
	}
	t := &transfer{id: id, f: f, path: p, size: st.Size(), acked: make(chan int, 64), cancel: make(chan struct{})}
	fm.mu.Lock()
	fm.tx[id] = t
	fm.mu.Unlock()
	fm.s.send(map[string]any{"type": "file-meta", "id": id, "name": filepath.Base(p), "size": st.Size()})
	go func() {
		defer fm.remove(id)
		buf := make([]byte, 1+idLen+chunkSize)
		buf[0] = 'F'
		copy(buf[1:], id)
		sent, acked := 0, 0
		for {
			for sent-acked >= fileWindow {
				select {
				case n := <-t.acked:
					acked = n
				case <-t.cancel:
					return
				case <-time.After(60 * time.Second):
					fm.fail(id, errors.New("transfer stalled"))
					return
				}
			}
			n, err := io.ReadFull(f, buf[1+idLen:])
			if n > 0 {
				if fm.s.sendBinary(buf[:1+idLen+n]) != nil {
					return
				}
				sent++
				t.done += int64(n)
			}
			if err == io.EOF || err == io.ErrUnexpectedEOF {
				fm.s.send(map[string]any{"type": "file-done", "id": id, "size": t.done})
				log.Printf("sent %s (%d bytes)", p, t.done)
				return
			}
			if err != nil {
				fm.fail(id, err)
				return
			}
		}
	}()
}

// put receives a file from the technician into dir.
func (fm *fileManager) put(m map[string]any) {
	id, _ := m["id"].(string)
	dir, _ := m["dir"].(string)
	name, _ := m["name"].(string)
	size, _ := m["size"].(float64)
	if !validID(id) {
		return
	}
	name = filepath.Base(strings.ReplaceAll(name, `\`, "/"))
	if name == "." || name == "/" || name == "" || strings.HasPrefix(name, "..") {
		fm.fail(id, errors.New("bad file name"))
		return
	}
	if dir == "" || dir == "/" {
		dir = defaultDropDir()
	}
	dir = filepath.Clean(dir)
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		fm.fail(id, fmt.Errorf("folder not found: %s", dir))
		return
	}
	final := uniquePath(filepath.Join(dir, name))
	part := final + ".remora-part"
	f, err := os.OpenFile(part, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o644)
	if err != nil {
		fm.fail(id, err)
		return
	}
	t := &transfer{id: id, f: f, path: part, final: final, size: int64(size), acked: make(chan int, 1), cancel: make(chan struct{})}
	fm.mu.Lock()
	fm.tx[id] = t
	fm.mu.Unlock()
	fm.s.send(map[string]any{"type": "file-ack", "id": id, "n": 0, "path": final})
	if t.size == 0 {
		fm.finishPut(t)
	}
}

func (fm *fileManager) chunk(data []byte) {
	if len(data) < 1+idLen {
		return
	}
	id := string(data[1 : 1+idLen])
	fm.mu.Lock()
	t := fm.tx[id]
	fm.mu.Unlock()
	if t == nil || t.final == "" {
		return
	}
	payload := data[1+idLen:]
	if t.done+int64(len(payload)) > t.size {
		fm.fail(id, errors.New("more data than announced"))
		return
	}
	if _, err := t.f.Write(payload); err != nil {
		fm.fail(id, err)
		return
	}
	t.done += int64(len(payload))
	t.recvN++
	fm.s.send(map[string]any{"type": "file-ack", "id": id, "n": t.recvN})
	if t.done == t.size {
		fm.finishPut(t)
	}
}

func (fm *fileManager) finishPut(t *transfer) {
	if err := t.f.Close(); err != nil {
		fm.fail(t.id, err)
		return
	}
	t.f = nil
	if err := os.Rename(t.path, t.final); err != nil {
		fm.fail(t.id, err)
		return
	}
	log.Printf("received %s (%d bytes)", t.final, t.done)
	fm.s.send(map[string]any{"type": "file-done", "id": t.id, "path": t.final, "size": t.done})
	fm.remove(t.id)
}

func (fm *fileManager) ack(m map[string]any) {
	id, _ := m["id"].(string)
	n, _ := m["n"].(float64)
	fm.mu.Lock()
	t := fm.tx[id]
	fm.mu.Unlock()
	if t != nil && t.final == "" {
		select {
		case t.acked <- int(n):
		default:
		}
	}
}

func (fm *fileManager) closeAll() {
	fm.mu.Lock()
	ids := make([]string, 0, len(fm.tx))
	for id := range fm.tx {
		ids = append(ids, id)
	}
	fm.mu.Unlock()
	for _, id := range ids {
		fm.remove(id)
	}
}

func uniquePath(p string) string {
	if _, err := os.Stat(p); os.IsNotExist(err) {
		return p
	}
	ext := filepath.Ext(p)
	base := strings.TrimSuffix(p, ext)
	for i := 1; ; i++ {
		c := fmt.Sprintf("%s (%d)%s", base, i, ext)
		if _, err := os.Stat(c); os.IsNotExist(err) {
			return c
		}
	}
}

func defaultDropDir() string {
	d := filepath.Join(userHomeDir(), "Downloads")
	if st, err := os.Stat(d); err == nil && st.IsDir() {
		return d
	}
	return userHomeDir()
}
