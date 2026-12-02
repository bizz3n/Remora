package main

import (
	"bytes"
	"image"
	"image/jpeg"
	"testing"
)

func TestMakeSnapshotFitsBox(t *testing.T) {
	for _, c := range []struct{ w, h, ew, eh int }{
		{2560, 720, 960, 270},  // two monitors side by side
		{1920, 1080, 960, 540}, // one full HD monitor
		{800, 600, 720, 540},   // limited by height
		{640, 400, 640, 400},   // small: not enlarged
	} {
		b := makeSnapshot(image.NewRGBA(image.Rect(0, 0, c.w, c.h)))
		if len(b) < 2 || b[0] != 'S' {
			t.Fatalf("%dx%d: missing prefix", c.w, c.h)
		}
		img, err := jpeg.Decode(bytes.NewReader(b[1:]))
		if err != nil {
			t.Fatal(err)
		}
		if got := img.Bounds().Size(); got.X != c.ew || got.Y != c.eh {
			t.Errorf("%dx%d: got %v, want %dx%d", c.w, c.h, got, c.ew, c.eh)
		}
	}
}

func TestCollectSysinfo(t *testing.T) {
	si := collectSysinfo()
	if si.Machine == "" || si.OS == "" || si.CPUThreads < 1 || si.AgentVersion != version || si.TimeZone == "" {
		t.Fatalf("missing basics: %+v", si)
	}
}
