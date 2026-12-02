package main

import (
	"log"
	"sync"
)

// backend injects input on the local OS. Coordinates are global desktop pixels.
type backend interface {
	move(x, y int)
	button(b int, down bool) // 0 left, 1 middle, 2 right
	wheel(dy int)            // positive = scroll down
	key(k keyDef, down bool)
	typeText(s string)
}

// Input translates viewer messages into backend calls and tracks held keys and buttons.
type Input struct {
	mu      sync.Mutex
	scr     ScreenSource
	be      backend
	held    map[string]keyDef
	buttons map[int]bool
}

func newInput(scr ScreenSource) *Input {
	in := &Input{scr: scr, held: map[string]keyDef{}, buttons: map[int]bool{}}
	if d, ok := scr.(*demoScreen); ok {
		in.be = &demoBackend{d}
	} else {
		be, err := newBackend()
		if err != nil {
			log.Println("input disabled:", err)
			in.be = nopBackend{}
		} else {
			in.be = be
		}
	}
	return in
}

func num(m map[string]any, k string) float64 { f, _ := m[k].(float64); return f }

func (in *Input) toPixels(m map[string]any) (int, int) {
	b := in.scr.Bounds()
	x := b.Min.X + int(num(m, "x")*float64(b.Dx()-1)+0.5)
	y := b.Min.Y + int(num(m, "y")*float64(b.Dy()-1)+0.5)
	return x, y
}

func (in *Input) Handle(m map[string]any) {
	in.mu.Lock()
	defer in.mu.Unlock()
	switch m["kind"] {
	case "mm":
		in.be.move(in.toPixels(m))
	case "md", "mu":
		in.be.move(in.toPixels(m))
		b := int(num(m, "b"))
		down := m["kind"] == "md"
		in.buttons[b] = down
		in.be.button(b, down)
	case "wheel":
		in.be.wheel(int(num(m, "dy")))
	case "kd", "ku":
		code, _ := m["code"].(string)
		k, ok := keyByCode[code]
		if !ok {
			return
		}
		down := m["kind"] == "kd"
		if down {
			in.held[code] = k
		} else {
			delete(in.held, code)
		}
		in.be.key(k, down)
	case "text":
		s, _ := m["text"].(string)
		in.be.typeText(s)
	}
}

// Combo sends key combinations the technician's own OS would intercept.
func (in *Input) Combo(c string) {
	in.mu.Lock()
	defer in.mu.Unlock()
	press := func(codes ...string) {
		for _, c := range codes {
			in.be.key(keyByCode[c], true)
		}
		for i := len(codes) - 1; i >= 0; i-- {
			in.be.key(keyByCode[codes[i]], false)
		}
	}
	switch c {
	case "win":
		press("MetaLeft")
	case "alttab":
		press("AltLeft", "Tab")
	case "taskmgr":
		press("ControlLeft", "ShiftLeft", "Escape")
	}
}

// ReleaseAll lifts any keys and buttons still held, e.g. when the viewer disconnects.
func (in *Input) ReleaseAll() {
	in.mu.Lock()
	defer in.mu.Unlock()
	for code, k := range in.held {
		in.be.key(k, false)
		delete(in.held, code)
	}
	for b, down := range in.buttons {
		if down {
			in.be.button(b, false)
		}
		delete(in.buttons, b)
	}
}

type nopBackend struct{}

func (nopBackend) move(int, int)    {}
func (nopBackend) button(int, bool) {}
func (nopBackend) wheel(int)        {}
func (nopBackend) key(keyDef, bool) {}
func (nopBackend) typeText(string)  {}

type demoBackend struct{ d *demoScreen }

func (b *demoBackend) move(x, y int)          { b.d.mx, b.d.my = x, y }
func (b *demoBackend) button(btn int, d bool) { log.Printf("demo: button %d down=%v", btn, d) }
func (b *demoBackend) wheel(dy int)           { log.Printf("demo: wheel %d", dy) }
func (b *demoBackend) key(k keyDef, d bool)   { log.Printf("demo: key %s down=%v", k.code, d) }
func (b *demoBackend) typeText(s string)      { log.Printf("demo: type %q", s) }
