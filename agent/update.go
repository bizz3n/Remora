package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Auto-update. When an installed agent connects it tells the server its platform and the
// SHA-256 of its own executable. If the server has a different build for that platform it
// replies with {"type":"update", sha256, size, path}. The agent downloads the file over
// HTTPS with its machine key, checks size and SHA-256 against what the authenticated
// connection said, and only then installs it (see applyUpdate per platform). Installers
// aren't code-signed, so this hash check is what proves the file came from our server.

var (
	selfHashOnce sync.Once
	selfHash     string
	updating     atomic.Bool
	failedMu     sync.Mutex
	failedBuilds = map[string]time.Time{} // sha256 -> when it last failed
)

func platformName() string { return runtime.GOOS + "-" + runtime.GOARCH }

// ownBuild is the hex SHA-256 of the running executable, or "" if it can't be read.
func ownBuild() string {
	selfHashOnce.Do(func() {
		exe, err := os.Executable()
		if err != nil {
			return
		}
		f, err := os.Open(exe)
		if err != nil {
			return
		}
		defer f.Close()
		h := sha256.New()
		if _, err := io.Copy(h, f); err == nil {
			selfHash = hex.EncodeToString(h.Sum(nil))
		}
	})
	return selfHash
}

// updateHello adds the auto-update fields to an unattended hello.
func updateHello(hello map[string]any) map[string]any {
	if canAutoUpdate() {
		hello["platform"] = platformName()
		hello["build"] = ownBuild()
		hello["autoUpdate"] = true
	}
	return hello
}

type updateOffer struct {
	SHA256 string
	Size   int64
	Path   string
}

func parseUpdateOffer(m map[string]any) (updateOffer, error) {
	o := updateOffer{}
	o.SHA256, _ = m["sha256"].(string)
	size, _ := m["size"].(float64)
	o.Size = int64(size)
	o.Path, _ = m["path"].(string)
	o.SHA256 = strings.ToLower(o.SHA256)
	if len(o.SHA256) != 64 || strings.Trim(o.SHA256, "0123456789abcdef") != "" {
		return o, errors.New("bad sha256")
	}
	if o.Size <= 0 || o.Size > 200<<20 {
		return o, errors.New("bad size")
	}
	if !strings.HasPrefix(o.Path, "/api/agent/update/") || strings.Contains(o.Path, "..") {
		return o, errors.New("bad path")
	}
	return o, nil
}

// handleUpdate runs in its own goroutine for an "update" message on an unattended connection.
func (s *session) handleUpdate(m map[string]any) {
	if !canAutoUpdate() {
		return
	}
	offer, err := parseUpdateOffer(m)
	if err != nil {
		log.Println("update: ignoring offer:", err)
		return
	}
	if offer.SHA256 == ownBuild() {
		return
	}
	failedMu.Lock()
	last, failed := failedBuilds[offer.SHA256]
	failedMu.Unlock()
	if failed && time.Since(last) < 6*time.Hour {
		return // don't retry a broken build on every reconnect
	}
	if !updating.CompareAndSwap(false, true) {
		return
	}
	defer updating.Store(false)

	// Don't cut off a technician who is working: wait until nobody is connected.
	for {
		statusMu.Lock()
		busy := len(curStatus.Viewers) > 0
		statusMu.Unlock()
		s.mu.Lock()
		closed := s.closed
		s.mu.Unlock()
		if closed {
			return // offered again on the next connection
		}
		if !busy {
			break
		}
		time.Sleep(30 * time.Second)
	}

	log.Printf("update: downloading build %s (%d bytes)", offer.SHA256[:12], offer.Size)
	err = func() error {
		cfg, err := loadConfig()
		if err != nil {
			return err
		}
		newPath, err := downloadUpdate(cfg, offer, updateStagingPath())
		if err != nil {
			return err
		}
		return applyUpdate(newPath)
	}()
	if err != nil {
		log.Println("update failed:", err)
		failedMu.Lock()
		failedBuilds[offer.SHA256] = time.Now()
		failedMu.Unlock()
		s.send(map[string]any{"type": "update-result", "ok": false, "error": err.Error()})
		return
	}
	log.Printf("update: installed build %s, restarting", offer.SHA256[:12])
	s.send(map[string]any{"type": "update-result", "ok": true})
	restartAfterUpdate()
}

// downloadUpdate fetches the offered build next to the installed agent and verifies it.
// It returns the path of the verified file.
func downloadUpdate(cfg *Config, offer updateOffer, dest string) (string, error) {
	req, err := http.NewRequest("GET", strings.TrimRight(cfg.Server, "/")+offer.Path, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("X-Remora-Machine", cfg.ID)
	req.Header.Set("X-Remora-Key", cfg.Key)
	client := &http.Client{Timeout: 15 * time.Minute, Transport: &http.Transport{Proxy: http.ProxyFromEnvironment}}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return "", fmt.Errorf("download: server said %s", resp.Status)
	}
	os.Remove(dest)
	f, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(resp.Body, offer.Size+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil && n != offer.Size {
		err = fmt.Errorf("download: got %d bytes, expected %d", n, offer.Size)
	}
	if err == nil {
		if got := hex.EncodeToString(h.Sum(nil)); got != offer.SHA256 {
			err = fmt.Errorf("download: checksum mismatch (got %s, expected %s)", got[:12], offer.SHA256[:12])
		}
	}
	if err != nil {
		os.Remove(dest)
		return "", err
	}
	return dest, nil
}
