package main

import (
	"bytes"
	_ "embed"
	"image"
	"image/color"
	"image/png"
	"math"
	"strings"

	"golang.org/x/image/draw"
)

//go:embed tray_icon.png
var trayIconPNG []byte

// Status dot colours for the tray icon.
var (
	dotGreen = color.NRGBA{0x22, 0xc5, 0x5e, 0xff}
	dotAmber = color.NRGBA{0xf5, 0x9e, 0x0b, 0xff}
	dotRed   = color.NRGBA{0xef, 0x44, 0x44, 0xff}
	dotBlue  = color.NRGBA{0x3b, 0x82, 0xf6, 0xff}
)

// makeTrayIcon returns a size x size PNG of the Remora logo with a status dot in the
// bottom-right corner (no dot when dot.A is 0).
func makeTrayIcon(size int, dot color.NRGBA) []byte {
	src, err := png.Decode(bytes.NewReader(trayIconPNG))
	if err != nil {
		return nil
	}
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	draw.CatmullRom.Scale(img, img.Bounds(), src, src.Bounds(), draw.Over, nil)
	if dot.A != 0 {
		s := float64(size)
		cx, cy := s*0.74, s*0.74
		rOuter, rInner := s*0.27, s*0.19
		ring := color.NRGBA{0xff, 0xff, 0xff, 0xff}
		for y := 0; y < size; y++ {
			for x := 0; x < size; x++ {
				if a := circleCoverage(float64(x), float64(y), cx, cy, rOuter); a > 0 {
					blend(img, x, y, ring, a)
				}
				if a := circleCoverage(float64(x), float64(y), cx, cy, rInner); a > 0 {
					blend(img, x, y, dot, a)
				}
			}
		}
	}
	var buf bytes.Buffer
	png.Encode(&buf, img)
	return buf.Bytes()
}

// circleCoverage is how much of pixel (x,y) a circle covers, 4x4 supersampled.
func circleCoverage(x, y, cx, cy, r float64) float64 {
	n := 0
	for sy := 0; sy < 4; sy++ {
		for sx := 0; sx < 4; sx++ {
			px, py := x+(float64(sx)+0.5)/4, y+(float64(sy)+0.5)/4
			if math.Hypot(px-cx, py-cy) <= r {
				n++
			}
		}
	}
	return float64(n) / 16
}

func blend(img *image.NRGBA, x, y int, c color.NRGBA, a float64) {
	d := img.NRGBAAt(x, y)
	sa := a * float64(c.A) / 255
	da := float64(d.A) / 255
	oa := sa + da*(1-sa)
	if oa == 0 {
		return
	}
	mix := func(s, d uint8) uint8 {
		return uint8(math.Round((float64(s)*sa + float64(d)*da*(1-sa)) / oa))
	}
	img.SetNRGBA(x, y, color.NRGBA{mix(c.R, d.R), mix(c.G, d.G), mix(c.B, d.B), uint8(math.Round(oa * 255))})
}

// trayView turns the agent status into what the tray icon shows. svc is 1 when the
// Windows service is running, 0 when it is stopped, -1 when unknown.
type trayView struct {
	Dot   color.NRGBA
	Tip   string   // hover text
	Lines []string // menu lines
}

func makeTrayView(st AgentStatus, readErr error, svc int, nowMs int64) trayView {
	server := st.Server
	if server == "" {
		server = "the Remora server"
	}
	stale := readErr != nil || nowMs-st.Updated > 45_000
	switch {
	case svc == 0:
		return trayView{dotRed, "Remora: not running", []string{"Status: not running", "The Remora service is stopped."}}
	case stale:
		return trayView{dotAmber, "Remora: starting", []string{"Status: starting"}}
	case st.State == "connected" && len(st.Viewers) > 0:
		who := strings.Join(st.Viewers, ", ")
		return trayView{dotBlue, trimTip("Remora: " + who + " is connected to this computer"),
			[]string{"Status: technician connected", "Connected now: " + who, "Server: " + server}}
	case st.State == "connected":
		return trayView{dotGreen, trimTip("Remora: connected to " + server),
			[]string{"Status: connected", "Server: " + server, "No one is connected to this computer"}}
	case st.State == "error":
		lines := []string{"Status: not accepted by the server", "Server: " + server}
		if st.Error != "" {
			lines = append(lines, st.Error)
		}
		return trayView{dotRed, trimTip("Remora: " + firstNonEmpty(st.Error, "not accepted by the server")), lines}
	case st.State == "offline":
		lines := []string{"Status: offline, retrying", "Server: " + server}
		return trayView{dotAmber, trimTip("Remora: can't reach " + server + ", retrying"), lines}
	default:
		return trayView{dotAmber, trimTip("Remora: connecting to " + server), []string{"Status: connecting", "Server: " + server}}
	}
}

func trimTip(s string) string {
	if r := []rune(s); len(r) > 120 {
		return string(r[:117]) + "..."
	}
	return s
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}
