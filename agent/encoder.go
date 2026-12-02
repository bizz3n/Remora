package main

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/jpeg"

	"golang.org/x/image/draw"
)

// Frame encoding built for slow links:
//
//   - The screen is compared to the previous frame in 64x64 tiles; only changed areas are
//     sent (typing or a moving cursor costs a few KB instead of a whole screen).
//   - Quality levels trade sharpness for bandwidth: JPEG quality, resolution and, at the
//     lowest level, grayscale. In "auto" mode the stream loop moves between levels based
//     on how long the server takes to acknowledge each frame.
//
// Wire format (little endian), one binary WebSocket message per frame:
//
//	'R' u8 | version u8 (1) | width u16 | height u16 | flags u8 (1=key) | count u16
//	count × ( x u16 | y u16 | w u16 | h u16 | len u32 | JPEG bytes )

const tileSize = 64

type qualityLevel struct {
	Name    string
	Scale   float64 // 1 = full resolution
	Quality int
	Gray    bool
	MaxW    int // cap on encoded width (0 = none)
}

var levels = []qualityLevel{
	{"high", 1, 75, false, 0},
	{"balanced", 1, 55, false, 1920},
	{"low", 0.66, 40, false, 1600},
	{"minimal", 0.5, 30, true, 1280},
}

func levelIndex(name string) int {
	for i, l := range levels {
		if l.Name == name {
			return i
		}
	}
	return -1
}

type encoder struct {
	level   int
	prev    *image.RGBA // last sent frame, at encoded size
	scaled  *image.RGBA
	lastKey bool
}

func newEncoder() *encoder { return &encoder{level: levelIndex("balanced")} }

func (e *encoder) setLevel(i int) {
	if i < 0 || i >= len(levels) || i == e.level {
		return
	}
	e.level = i
	e.prev = nil // dimensions/quality changed: next frame is a keyframe
}

func (e *encoder) targetSize(w, h int) (int, int) {
	l := levels[e.level]
	s := l.Scale
	if l.MaxW > 0 && float64(w)*s > float64(l.MaxW) {
		s = float64(l.MaxW) / float64(w)
	}
	tw, th := int(float64(w)*s+0.5), int(float64(h)*s+0.5)
	return tw &^ 1, th &^ 1
}

// encode returns the frame message, or nil if nothing changed (and force is false).
func (e *encoder) encode(src *image.RGBA, force bool) []byte {
	sb := src.Bounds()
	tw, th := e.targetSize(sb.Dx(), sb.Dy())
	cur := src
	if tw != sb.Dx() || th != sb.Dy() {
		if e.scaled == nil || e.scaled.Rect.Dx() != tw || e.scaled.Rect.Dy() != th {
			e.scaled = image.NewRGBA(image.Rect(0, 0, tw, th))
		}
		draw.ApproxBiLinear.Scale(e.scaled, e.scaled.Rect, src, sb, draw.Src, nil)
		cur = e.scaled
	} else if sb.Min != (image.Point{}) {
		cur = &image.RGBA{Pix: src.Pix, Stride: src.Stride, Rect: image.Rect(0, 0, sb.Dx(), sb.Dy())}
	}

	key := force || e.prev == nil || e.prev.Rect != cur.Rect
	var rects []image.Rectangle
	if key {
		rects = []image.Rectangle{cur.Rect}
	} else {
		rects = changedRects(e.prev, cur)
		if len(rects) == 0 {
			return nil
		}
	}

	// Remember what the viewer now shows.
	if e.prev == nil || e.prev.Rect != cur.Rect {
		e.prev = image.NewRGBA(cur.Rect)
	}
	for _, r := range rects {
		for y := r.Min.Y; y < r.Max.Y; y++ {
			o, po := cur.PixOffset(r.Min.X, y), e.prev.PixOffset(r.Min.X, y)
			copy(e.prev.Pix[po:po+r.Dx()*4], cur.Pix[o:o+r.Dx()*4])
		}
	}

	l := levels[e.level]
	var buf bytes.Buffer
	hdr := []byte{'R', 1, 0, 0, 0, 0, 0, 0, 0}
	binary.LittleEndian.PutUint16(hdr[2:], uint16(cur.Rect.Dx()))
	binary.LittleEndian.PutUint16(hdr[4:], uint16(cur.Rect.Dy()))
	if key {
		hdr[6] = 1
	}
	binary.LittleEndian.PutUint16(hdr[7:], uint16(len(rects)))
	buf.Write(hdr)
	var jb bytes.Buffer
	for _, r := range rects {
		jb.Reset()
		var sub image.Image = cur.SubImage(r)
		if l.Gray {
			g := image.NewGray(r)
			draw.Draw(g, r, sub, r.Min, draw.Src)
			sub = g
		}
		if err := jpeg.Encode(&jb, sub, &jpeg.Options{Quality: l.Quality}); err != nil {
			continue
		}
		th := make([]byte, 12)
		binary.LittleEndian.PutUint16(th[0:], uint16(r.Min.X))
		binary.LittleEndian.PutUint16(th[2:], uint16(r.Min.Y))
		binary.LittleEndian.PutUint16(th[4:], uint16(r.Dx()))
		binary.LittleEndian.PutUint16(th[6:], uint16(r.Dy()))
		binary.LittleEndian.PutUint32(th[8:], uint32(jb.Len()))
		buf.Write(th)
		buf.Write(jb.Bytes())
	}
	e.lastKey = key
	return buf.Bytes()
}

// changedRects compares two same-size frames tile by tile and returns merged rectangles
// covering the changed tiles. If most of the screen changed, it returns one full rectangle
// (one JPEG compresses better than many small ones).
func changedRects(a, b *image.RGBA) []image.Rectangle {
	w, h := b.Rect.Dx(), b.Rect.Dy()
	cols, rows := (w+tileSize-1)/tileSize, (h+tileSize-1)/tileSize
	dirty := make([]bool, cols*rows)
	n := 0
	for ty := 0; ty < rows; ty++ {
		y0, y1 := ty*tileSize, min((ty+1)*tileSize, h)
		for tx := 0; tx < cols; tx++ {
			x0, x1 := tx*tileSize*4, min((tx+1)*tileSize, w)*4
			for y := y0; y < y1; y++ {
				oa, ob := y*a.Stride, y*b.Stride
				if !bytes.Equal(a.Pix[oa+x0:oa+x1], b.Pix[ob+x0:ob+x1]) {
					dirty[ty*cols+tx] = true
					n++
					break
				}
			}
		}
	}
	if n == 0 {
		return nil
	}
	if n*10 > cols*rows*6 {
		return []image.Rectangle{b.Rect}
	}
	// Merge runs of dirty tiles in each row, then stack identical runs from adjacent rows.
	type run struct{ x0, x1, y0, y1 int }
	var out []run
	open := map[[2]int]int{} // (x0,x1) -> index of run ending on previous row
	for ty := 0; ty < rows; ty++ {
		next := map[[2]int]int{}
		for tx := 0; tx < cols; {
			if !dirty[ty*cols+tx] {
				tx++
				continue
			}
			s := tx
			for tx < cols && dirty[ty*cols+tx] {
				tx++
			}
			k := [2]int{s, tx}
			if i, ok := open[k]; ok {
				out[i].y1 = ty + 1
				next[k] = i
			} else {
				out = append(out, run{s, tx, ty, ty + 1})
				next[k] = len(out) - 1
			}
		}
		open = next
	}
	rects := make([]image.Rectangle, len(out))
	for i, r := range out {
		rects[i] = image.Rect(r.x0*tileSize, r.y0*tileSize, min(r.x1*tileSize, w), min(r.y1*tileSize, h))
	}
	return rects
}
