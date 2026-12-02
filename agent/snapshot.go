package main

import (
	"bytes"
	"image"
	"image/jpeg"
	"log"
	"time"

	"golang.org/x/image/draw"
)

// Snapshots: a small JPEG of all screens that the dashboard shows as a thumbnail. Sent
// every few minutes and when a technician asks for one, only by installed (unattended)
// agents. When the picture hasn't changed, only a tiny "unchanged" note is sent, so an
// idle PC costs almost nothing.

const (
	snapshotEvery  = 5 * time.Minute
	sysinfoEvery   = 6 * time.Hour
	presenceEvery  = time.Minute
	snapMaxW       = 960
	snapMaxH       = 540
	snapJPEGQ      = 55
	snapshotPrefix = 'S'
)

// makeSnapshot scales img to fit snapMaxW x snapMaxH and encodes it as JPEG.
func makeSnapshot(img *image.RGBA) []byte {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w <= 0 || h <= 0 {
		return nil
	}
	scale := min(float64(snapMaxW)/float64(w), float64(snapMaxH)/float64(h), 1)
	tw, th := max(1, int(float64(w)*scale)), max(1, int(float64(h)*scale))
	var src image.Image = img
	if tw != w || th != h {
		dst := image.NewRGBA(image.Rect(0, 0, tw, th))
		draw.BiLinear.Scale(dst, dst.Bounds(), img, b, draw.Src, nil)
		src = dst
	}
	var buf bytes.Buffer
	buf.WriteByte(snapshotPrefix)
	if err := jpeg.Encode(&buf, src, &jpeg.Options{Quality: snapJPEGQ}); err != nil {
		return nil
	}
	return buf.Bytes()
}

// backgroundLoop sends snapshots, machine info and presence (idle time, signed-in user)
// for an installed agent until the connection closes.
func (s *session) backgroundLoop() {
	var lastHash uint32
	var haveHash bool
	snapshot := func(force bool) {
		scr, err := newScreenSource(*flagDemo)
		if err != nil {
			return
		}
		defer scr.Close()
		scr.Select(-1) // all screens
		img, _, _, hash, err := scr.Capture()
		if err != nil {
			log.Println("snapshot:", err)
			return
		}
		if !force && haveHash && hash == lastHash {
			s.send(map[string]string{"type": "snapshot-unchanged"})
			return
		}
		if b := makeSnapshot(img); b != nil && s.sendBinary(b) == nil {
			lastHash, haveHash = hash, true
		}
	}
	sysinfo := func() { s.send(map[string]any{"type": "sysinfo", "info": collectSysinfo()}) }
	presence := func() { s.send(map[string]any{"type": "presence", "user": consoleUserName(), "idle": idleSeconds()}) }

	time.Sleep(3 * time.Second) // let the connection settle first
	if s.isClosed() {
		return
	}
	sysinfo()
	snapshot(true)
	snapT, infoT, presT := time.NewTicker(snapshotEvery), time.NewTicker(sysinfoEvery), time.NewTicker(presenceEvery)
	defer snapT.Stop()
	defer infoT.Stop()
	defer presT.Stop()
	for {
		select {
		case <-s.done:
			return
		case <-snapT.C:
			snapshot(false)
		case <-s.snapReq:
			snapshot(true)
			snapT.Reset(snapshotEvery)
		case <-infoT.C:
			sysinfo()
		case <-s.infoReq:
			sysinfo()
			presence()
		case <-presT.C:
			presence()
		}
	}
}

func (s *session) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

func poke(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}
