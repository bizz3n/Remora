//go:build windows

package main

import (
	"fmt"
	"image/color"
	"log"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// chatWindow is a small native window where the person at the computer reads technician
// messages and types replies. It runs on its own OS thread with its own message loop, and
// is created hidden the first time it is needed. Closing it only hides it, so the
// conversation stays until the process exits.
//
// It is hosted by a process running as the signed-in user: the tray icon process for
// installed agents (fed through a pipe from the SYSTEM helper, see chatpipe_windows.go),
// or the agent itself for one-time support sessions.

var (
	pShowWindow        = user32.NewProc("ShowWindow")
	pIsWindowVisible   = user32.NewProc("IsWindowVisible")
	pSetWindowPos      = user32.NewProc("SetWindowPos")
	pMoveWindow        = user32.NewProc("MoveWindow")
	pGetClientRect     = user32.NewProc("GetClientRect")
	pSendMessage       = user32.NewProc("SendMessageW")
	pSetWindowText     = user32.NewProc("SetWindowTextW")
	pGetWindowText     = user32.NewProc("GetWindowTextW")
	pGetWindowTextLen  = user32.NewProc("GetWindowTextLengthW")
	pIsDialogMessage   = user32.NewProc("IsDialogMessageW")
	pSetFocus          = user32.NewProc("SetFocus")
	pFlashWindowEx     = user32.NewProc("FlashWindowEx")
	pGetDpiForWindow   = user32.NewProc("GetDpiForWindow")
	pSystemParamsInfo  = user32.NewProc("SystemParametersInfoW")
	pLoadCursor        = user32.NewProc("LoadCursorW")
	pGetForegroundWnd  = user32.NewProc("GetForegroundWindow")
	pAdjustWindowRect  = user32.NewProc("AdjustWindowRectEx")
	pAdjustWindowRectD = user32.NewProc("AdjustWindowRectExForDpi")
	gdi32              = windows.NewLazySystemDLL("gdi32.dll")
	pCreateFont        = gdi32.NewProc("CreateFontW")
	pDeleteObject      = gdi32.NewProc("DeleteObject")
	pSetBkColor        = gdi32.NewProc("SetBkColor")
	pGetSysColorBrush  = user32.NewProc("GetSysColorBrush")
	pGetSysColor       = user32.NewProc("GetSysColor")
)

const (
	wsOverlappedWindow = 0x00CF0000
	wsChild            = 0x40000000
	wsVisible          = 0x10000000
	wsVScroll          = 0x00200000
	wsTabStop          = 0x00010000
	wsBorder           = 0x00800000
	wsExClientEdge     = 0x00000200
	esMultiline        = 0x0004
	esAutoVScroll      = 0x0040
	esAutoHScroll      = 0x0080
	esReadOnly         = 0x0800
	bsDefPushButton    = 0x0001
	emSetSel           = 0x00B1
	emReplaceSel       = 0x00C2
	emScrollCaret      = 0x00B7
	emSetLimitText     = 0x00C5
	emSetCueBanner     = 0x1501
	wmSetFont          = 0x0030
	wmSetIcon          = 0x0080
	wmClose            = 0x0010
	wmSize             = 0x0005
	wmCtlColorStatic   = 0x0138
	wmDpiChanged       = 0x02E0
	wmGetMinMaxInfo    = 0x0024
	wmChatRun          = 0x8000 + 2 // WM_APP+2: run queued functions on the window thread
	swHide             = 0
	swShowNormal       = 1
	swShowNoActivate   = 4
	swpNoSize          = 0x0001
	swpNoMove          = 0x0002
	swpNoZOrder        = 0x0004
	swpNoActivate      = 0x0010
	swpShowWindow      = 0x0040
	idOK               = 1
	idCancel           = 2
	idChatInput        = 101
	colorWindow        = 5
	spiGetWorkArea     = 0x0030
	flashwAll          = 0x3
	flashwTimerNoFG    = 0xC
)

var (
	hwndTopmost   = ^uintptr(0)     // HWND_TOPMOST = -1
	hwndNoTopmost = ^uintptr(0) - 1 // HWND_NOTOPMOST = -2
)

type rect struct{ Left, Top, Right, Bottom int32 }

type flashInfo struct {
	CbSize    uint32
	Hwnd      uintptr
	DwFlags   uint32
	UCount    uint32
	DwTimeout uint32
}

type chatWindow struct {
	onSend   func(text string) error // called off the window thread
	onNotify func(from, text string) // optional: e.g. a tray balloon

	once      sync.Once
	readyOnce sync.Once
	ready     chan struct{}
	mu        sync.Mutex
	queue     []func()
	hwnd      uintptr
	status    uintptr // label above the conversation
	history   uintptr // read-only conversation
	input     uintptr
	sendBtn   uintptr
	font      uintptr
	dpi       int
	techs     []string
}

var chatWin *chatWindow // the window of this process, if any

func newChatWindow(onSend func(string) error) *chatWindow {
	w := &chatWindow{onSend: onSend, ready: make(chan struct{})}
	chatWin = w
	return w
}

// ok creates the window if needed and reports whether it exists.
func (w *chatWindow) ok() bool {
	w.once.Do(func() { go w.loop() })
	<-w.ready
	return w.hwnd != 0
}

// run executes f on the window thread, creating the window first if needed.
func (w *chatWindow) run(f func()) {
	if !w.ok() {
		return
	}
	w.mu.Lock()
	w.queue = append(w.queue, f)
	w.mu.Unlock()
	pPostMessage.Call(w.hwnd, wmChatRun, 0, 0)
}

// Incoming shows a technician's message and brings the window up.
func (w *chatWindow) Incoming(from, text string, t time.Time) {
	w.run(func() {
		w.appendLine(from, t, text)
		w.surface()
	})
	if w.onNotify != nil {
		w.onNotify(from, text)
	}
}

// Note adds a grey-ish line from Remora itself (no sender).
func (w *chatWindow) Note(text string) {
	w.run(func() { w.appendRaw("(" + text + ")\r\n\r\n") })
}

// Open shows the window and puts the cursor in the reply box (user asked for it).
func (w *chatWindow) Open() {
	w.run(func() {
		pShowWindow.Call(w.hwnd, swShowNormal)
		pSetForeground.Call(w.hwnd)
		pSetFocus.Call(w.input)
	})
}

// SetTechs updates the line saying who is connected.
func (w *chatWindow) SetTechs(names []string) {
	w.run(func() {
		w.techs = append([]string{}, names...)
		w.updateStatus()
	})
}

func (w *chatWindow) updateStatus() {
	s := "No technician is connected right now. You can still leave a message."
	if len(w.techs) > 0 {
		s = "Connected: " + strings.Join(w.techs, ", ")
	}
	setText(w.status, s)
}

func (w *chatWindow) loop() {
	runtime.LockOSThread() // windows belong to the thread that made them
	defer w.markReady()
	if err := w.create(); err != nil {
		log.Println("chat window:", err)
	}
}

func (w *chatWindow) markReady() { w.readyOnce.Do(func() { close(w.ready) }) }

func (w *chatWindow) create() error {
	var hinst windows.Handle
	windows.GetModuleHandleEx(0, nil, &hinst)
	cls, _ := windows.UTF16PtrFromString("RemoraChatWindow")
	cursor, _, _ := pLoadCursor.Call(0, 32512) // IDC_ARROW
	brush, _, _ := pGetSysColorBrush.Call(colorWindow)
	wc := wndClassEx{LpfnWndProc: windows.NewCallback(chatWndProc), HInstance: uintptr(hinst), LpszClassName: cls,
		HCursor: cursor, HbrBackground: brush}
	if big := iconHandle(32); big != 0 {
		wc.HIcon = big
	}
	wc.HIconSm = iconHandle(16)
	wc.CbSize = uint32(unsafe.Sizeof(wc))
	if r, _, err := pRegisterClassEx.Call(uintptr(unsafe.Pointer(&wc))); r == 0 {
		return fmt.Errorf("RegisterClassEx: %v", err)
	}
	title, _ := windows.UTF16PtrFromString("Remora: chat with your technician")
	hwnd, _, err := pCreateWindowEx.Call(0, uintptr(unsafe.Pointer(cls)), uintptr(unsafe.Pointer(title)), wsOverlappedWindow,
		0, 0, 400, 480, 0, 0, uintptr(hinst), 0)
	if hwnd == 0 {
		return fmt.Errorf("CreateWindowEx: %v", err)
	}
	w.hwnd = hwnd
	w.dpi = windowDPI(hwnd)
	edit, _ := windows.UTF16PtrFromString("EDIT")
	static, _ := windows.UTF16PtrFromString("STATIC")
	button, _ := windows.UTF16PtrFromString("BUTTON")
	child := func(cls *uint16, text string, style, exStyle, id uintptr) uintptr {
		t, _ := windows.UTF16PtrFromString(text)
		h, _, _ := pCreateWindowEx.Call(exStyle, uintptr(unsafe.Pointer(cls)), uintptr(unsafe.Pointer(t)),
			wsChild|wsVisible|style, 0, 0, 10, 10, hwnd, id, uintptr(hinst), 0)
		return h
	}
	w.status = child(static, "", 0, 0, 0)
	w.history = child(edit, "", wsVScroll|esMultiline|esAutoVScroll|esReadOnly|wsTabStop, wsExClientEdge, 0)
	w.input = child(edit, "", esAutoHScroll|wsTabStop, wsExClientEdge, idChatInput)
	w.sendBtn = child(button, "Send", bsDefPushButton|wsTabStop, 0, idOK)
	pSendMessage.Call(w.history, emSetLimitText, 1<<20, 0)
	pSendMessage.Call(w.input, emSetLimitText, chatMaxLen, 0)
	cue, _ := windows.UTF16PtrFromString("Type a reply and press Enter")
	pSendMessage.Call(w.input, emSetCueBanner, 1, uintptr(unsafe.Pointer(cue)))
	w.applyFont()
	w.updateStatus()

	// Size for this monitor's scaling and park it in the bottom-right corner of the work area.
	cw, ch := w.scale(380), w.scale(440)
	r := rect{0, 0, int32(cw), int32(ch)}
	if pAdjustWindowRectD.Find() == nil {
		pAdjustWindowRectD.Call(uintptr(unsafe.Pointer(&r)), wsOverlappedWindow, 0, 0, uintptr(w.dpi))
	} else {
		pAdjustWindowRect.Call(uintptr(unsafe.Pointer(&r)), wsOverlappedWindow, 0, 0)
	}
	var wa rect
	pSystemParamsInfo.Call(spiGetWorkArea, 0, uintptr(unsafe.Pointer(&wa)), 0)
	ww, wh := r.Right-r.Left, r.Bottom-r.Top
	m := int32(w.scale(16))
	pSetWindowPos.Call(hwnd, 0, uintptr(wa.Right-ww-m), uintptr(wa.Bottom-wh-m), uintptr(ww), uintptr(wh), swpNoZOrder|swpNoActivate)
	w.layout()
	chatHwnd = hwnd

	w.markReady()
	var msg winMsg
	for {
		r, _, _ := pGetMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(r) <= 0 {
			return nil
		}
		if r, _, _ := pIsDialogMessage.Call(hwnd, uintptr(unsafe.Pointer(&msg))); r != 0 {
			continue // Tab, Enter (Send) and Esc (hide)
		}
		pTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		pDispatchMessage.Call(uintptr(unsafe.Pointer(&msg)))
	}
}

var chatHwnd uintptr

func chatWndProc(hwnd, msg, wparam, lparam uintptr) uintptr {
	w := chatWin
	if w == nil || hwnd != chatHwnd {
		r, _, _ := pDefWindowProc.Call(hwnd, msg, wparam, lparam)
		return r
	}
	switch msg {
	case wmChatRun:
		w.mu.Lock()
		q := w.queue
		w.queue = nil
		w.mu.Unlock()
		for _, f := range q {
			f()
		}
		return 0
	case wmCommand:
		switch wparam & 0xffff {
		case idOK:
			w.sendTyped()
			return 0
		case idCancel:
			pShowWindow.Call(hwnd, swHide)
			return 0
		}
	case wmClose:
		pShowWindow.Call(hwnd, swHide)
		return 0
	case wmSize:
		w.layout()
		return 0
	case wmGetMinMaxInfo:
		mmi := (*[10]int32)(ptrFrom(lparam)) // ptMinTrackSize is fields 6,7
		mmi[6], mmi[7] = int32(w.scale(280)), int32(w.scale(260))
		return 0
	case wmDpiChanged:
		w.dpi = int(wparam & 0xffff)
		w.applyFont()
		r := (*rect)(ptrFrom(lparam))
		pSetWindowPos.Call(hwnd, 0, uintptr(r.Left), uintptr(r.Top), uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top), swpNoZOrder|swpNoActivate)
		return 0
	case wmCtlColorStatic: // white background for the label and the read-only conversation
		c, _, _ := pGetSysColor.Call(colorWindow)
		pSetBkColor.Call(wparam, c)
		b, _, _ := pGetSysColorBrush.Call(colorWindow)
		return b
	}
	r, _, _ := pDefWindowProc.Call(hwnd, msg, wparam, lparam)
	return r
}

func (w *chatWindow) scale(n int) int { return n * w.dpi / 96 }

func (w *chatWindow) applyFont() {
	face, _ := windows.UTF16PtrFromString("Segoe UI")
	h := -(10 * w.dpi / 72) // 10 pt
	f, _, _ := pCreateFont.Call(uintptr(int32(h)), 0, 0, 0, 400, 0, 0, 0, 1 /*DEFAULT_CHARSET*/, 0, 0, 5 /*CLEARTYPE_QUALITY*/, 0, uintptr(unsafe.Pointer(face)))
	if f == 0 {
		return
	}
	for _, c := range []uintptr{w.status, w.history, w.input, w.sendBtn} {
		pSendMessage.Call(c, wmSetFont, f, 1)
	}
	if w.font != 0 {
		pDeleteObject.Call(w.font)
	}
	w.font = f
}

func (w *chatWindow) layout() {
	var r rect
	pGetClientRect.Call(w.hwnd, uintptr(unsafe.Pointer(&r)))
	W, H := int(r.Right), int(r.Bottom)
	pad, gap := w.scale(10), w.scale(8)
	statusH, rowH, btnW := w.scale(20), w.scale(30), w.scale(72)
	move := func(h uintptr, x, y, cw, ch int) {
		if cw < 0 {
			cw = 0
		}
		if ch < 0 {
			ch = 0
		}
		pMoveWindow.Call(h, uintptr(x), uintptr(y), uintptr(cw), uintptr(ch), 1)
	}
	move(w.status, pad, pad, W-2*pad, statusH)
	histTop := pad + statusH + gap/2
	rowTop := H - pad - rowH
	move(w.history, pad, histTop, W-2*pad, rowTop-gap-histTop)
	move(w.input, pad, rowTop, W-2*pad-gap-btnW, rowH)
	move(w.sendBtn, W-pad-btnW, rowTop, btnW, rowH)
}

// surface shows the window without taking the keyboard away from what the user is doing,
// raises it above other windows once, and flashes its taskbar button.
func (w *chatWindow) surface() {
	if fg, _, _ := pGetForegroundWnd.Call(); fg == w.hwnd {
		return
	}
	pSetWindowPos.Call(w.hwnd, hwndTopmost, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate|swpShowWindow)
	pSetWindowPos.Call(w.hwnd, hwndNoTopmost, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate)
	fi := flashInfo{Hwnd: w.hwnd, DwFlags: flashwAll | flashwTimerNoFG}
	fi.CbSize = uint32(unsafe.Sizeof(fi))
	pFlashWindowEx.Call(uintptr(unsafe.Pointer(&fi)))
}

func (w *chatWindow) sendTyped() {
	text := cleanChatText(getText(w.input))
	if text == "" {
		return
	}
	setText(w.input, "")
	w.appendLine("You", time.Now(), text)
	noTech := len(w.techs) == 0
	go func() {
		if err := w.onSend(text); err != nil {
			w.Note("Not sent: " + err.Error())
		} else if noTech {
			w.Note("No technician is connected right now. They will see your message when they connect.")
		}
	}()
}

func (w *chatWindow) appendLine(from string, t time.Time, text string) {
	body := strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\n", "\r\n    ")
	w.appendRaw(fmt.Sprintf("%s  ·  %s\r\n    %s\r\n\r\n", from, t.Format("3:04 PM"), body))
}

func (w *chatWindow) appendRaw(s string) {
	n, _, _ := pGetWindowTextLen.Call(w.history)
	pSendMessage.Call(w.history, emSetSel, n, n)
	p, _ := windows.UTF16PtrFromString(s)
	pSendMessage.Call(w.history, emReplaceSel, 0, uintptr(unsafe.Pointer(p)))
	pSendMessage.Call(w.history, emScrollCaret, 0, 0)
}

func setText(h uintptr, s string) {
	p, _ := windows.UTF16PtrFromString(s)
	pSetWindowText.Call(h, uintptr(unsafe.Pointer(p)))
}

func getText(h uintptr) string {
	n, _, _ := pGetWindowTextLen.Call(h)
	buf := make([]uint16, n+1)
	pGetWindowText.Call(h, uintptr(unsafe.Pointer(&buf[0])), n+1)
	return windows.UTF16ToString(buf)
}

func windowDPI(hwnd uintptr) int {
	if pGetDpiForWindow.Find() == nil {
		if d, _, _ := pGetDpiForWindow.Call(hwnd); d >= 96 {
			return int(d)
		}
	}
	return 96
}

// iconHandle makes an HICON of the Remora logo (no status dot).
func iconHandle(size int) uintptr {
	png := makeTrayIcon(size, color.NRGBA{})
	if len(png) == 0 {
		return 0
	}
	h, _, _ := pCreateIconFromRes.Call(uintptr(unsafe.Pointer(&png[0])), uintptr(len(png)), 1, 0x00030000, uintptr(size), uintptr(size), 0)
	return h
}

// ptrFrom turns a window-message lParam that holds a pointer back into one.
func ptrFrom(p uintptr) unsafe.Pointer { return *(*unsafe.Pointer)(unsafe.Pointer(&p)) }
