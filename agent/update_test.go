package main

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestParseUpdateOffer(t *testing.T) {
	good := map[string]any{"size": float64(100), "path": "/api/agent/update/windows-amd64"}
	good["sha256"] = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
	if _, err := parseUpdateOffer(good); err != nil {
		t.Fatal(err)
	}
	for name, m := range map[string]map[string]any{
		"short hash": {"sha256": "abc", "size": float64(1), "path": "/api/agent/update/x"},
		"zero size":  {"sha256": good["sha256"], "size": float64(0), "path": "/api/agent/update/x"},
		"other path": {"sha256": good["sha256"], "size": float64(1), "path": "https://evil.example/x"},
		"dot dot":    {"sha256": good["sha256"], "size": float64(1), "path": "/api/agent/update/../../x"},
	} {
		if _, err := parseUpdateOffer(m); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestDownloadUpdate(t *testing.T) {
	body := []byte("new agent build")
	sum := sha256.Sum256(body)
	hash := hex.EncodeToString(sum[:])
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Remora-Machine") != "m-1" || r.Header.Get("X-Remora-Key") != "k" {
			http.Error(w, "no", 403)
			return
		}
		w.Write(body)
	}))
	defer srv.Close()
	dir := t.TempDir()
	dest := filepath.Join(dir, "new.exe")
	cfg := &Config{Server: srv.URL, ID: "m-1", Key: "k"}

	p, err := downloadUpdate(cfg, updateOffer{SHA256: hash, Size: int64(len(body)), Path: "/api/agent/update/x"}, dest)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(p); string(b) != string(body) {
		t.Fatal("wrong content")
	}

	wrong := "0000000000000000000000000000000000000000000000000000000000000000"
	if _, err := downloadUpdate(cfg, updateOffer{SHA256: wrong, Size: int64(len(body)), Path: "/api/agent/update/x"}, dest); err == nil {
		t.Fatal("accepted a file with the wrong checksum")
	}
	if _, err := os.Stat(dest); err == nil {
		t.Fatal("rejected download was left on disk")
	}
	if _, err := downloadUpdate(cfg, updateOffer{SHA256: hash, Size: 5, Path: "/api/agent/update/x"}, dest); err == nil {
		t.Fatal("accepted a file of the wrong size")
	}
	bad := &Config{Server: srv.URL, ID: "m-1", Key: "wrong"}
	if _, err := downloadUpdate(bad, updateOffer{SHA256: hash, Size: int64(len(body)), Path: "/api/agent/update/x"}, dest); err == nil {
		t.Fatal("download without a valid key succeeded")
	}
}
