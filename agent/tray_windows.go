//go:build windows

package main

import (
	"fmt"
	"image/color"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// The tray icon is a small per-user process ("remora-agent.exe tray") that the service
// starts for whoever is signed in at the console. It only reads the status file the
// service helper writes; it has no access to the machine key and talks to no one.

var (
	pRegisterClassEx   = user32.NewProc("RegisterClassExW")
	pCreateWindowEx    = user32.NewProc("CreateWindowExW")
	pDefWindowProc     = user32.NewProc("DefWindowProcW")
	pGetMessage        = user32.NewProc("GetMessageW")
	pTranslateMessage  = user32.NewProc("TranslateMessage")
	pDispatchMessage   = user32.NewProc("DispatchMessageW")
	pPostQuitMessage   = user32.NewProc("PostQuitMessage")
	pPostMessage       = user32.NewProc("PostMessageW")
	pSetTimer          = user32.NewProc("SetTimer")
	pRegisterWindowMsg = user32.NewProc("RegisterWindowMessageW")
	pCreatePopupMenu   = user32.NewProc("CreatePopupMenu")
	pAppendMenu        = user32.NewProc("AppendMenuW")
	pSetMenuDefault    = user32.NewProc("SetMenuDefaultItem")
	pTrackPopupMenu    = user32.NewProc("TrackPopupMenu")
	pDestroyMenu       = user32.NewProc("DestroyMenu")
	pGetCursorPos      = user32.NewProc("GetCursorPos")
	pSetForeground     = user32.NewProc("SetForegroundWindow")
	pGetSystemMetrics  = user32.NewProc("GetSystemMetrics")
	pCreateIconFromRes = user32.NewProc("CreateIconFromResourceEx")
	pDestroyIcon       = user32.NewProc("DestroyIcon")
	pShellNotifyIcon   = shell32.NewProc("Shell_NotifyIconW")
)

const (
	wmDestroy     = 0x0002
	wmCommand     = 0x0111
	wmTimer       = 0x0113
	wmNull        = 0x0000
	wmLButtonUp   = 0x0202
	wmRButtonUp   = 0x0205
	wmTrayMsg     = 0x8000 + 1 // WM_APP+1
	nimAdd        = 0
	nimModify     = 1
	nimDelete     = 2
	nifMessage    = 0x1
	nifIcon       = 0x2
	nifTip        = 0x4
	nifInfo       = 0x10
	niifInfo      = 0x1
	mfString      = 0x0
	mfGrayed      = 0x1
	mfSeparator   = 0x800
	tpmRightBtn   = 0x2
	tpmBottom     = 0x20
	tpmReturnCmd  = 0x100
	smCxSmIcon    = 49
	menuAbout     = 1
	menuChat      = 2
	statusTimerID = 1
)

type notifyIconData struct {
	CbSize           uint32
	HWnd             uintptr
	UID              uint32
	UFlags           uint32
	UCallbackMessage uint32
	HIcon            uintptr
	SzTip            [128]uint16
	DwState          uint32
	DwStateMask      uint32
	SzInfo           [256]uint16
	UTimeoutVersion  uint32
	SzInfoTitle      [64]uint16
	DwInfoFlags      uint32
	GuidItem         windows.GUID
	HBalloonIcon     uintptr
}

type wndClassEx struct {
	CbSize        uint32
	Style         uint32
	LpfnWndProc   uintptr
	CbClsExtra    int32
	CbWndExtra    int32
	HInstance     uintptr
	HIcon         uintptr
	HCursor       uintptr
	HbrBackground uintptr
	LpszMenuName  *uint16
	LpszClassName *uint16
	HIconSm       uintptr
}

type winMsg struct {
	HWnd    uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      struct{ X, Y int32 }
	Private uint32
}

type trayApp struct {
	hwnd         uintptr
	taskbarMsg   uint32
	icons        map[color.NRGBA]uintptr
	shownDot     color.NRGBA
	view         trayView
	status       AgentStatus
	viewers      map[string]bool
	firstRead    bool
	promoteUntil time.Time
	chat         *chatWindow
}

var theTray *trayApp

func runTray() {
	dir := filepath.Join(os.Getenv("LOCALAPPDATA"), "Remora")
	os.MkdirAll(dir, 0o755)
	if f, err := os.OpenFile(filepath.Join(dir, "tray.log"), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644); err == nil {
		log.SetOutput(f)
	}
	name, _ := windows.UTF16PtrFromString(`Local\RemoraTray`)
	if _, err := windows.CreateMutex(nil, false, name); err == windows.ERROR_ALREADY_EXISTS {
		log.Println("tray already running in this session")
		return
	}
	runtime.LockOSThread()

	t := &trayApp{icons: map[color.NRGBA]uintptr{}, viewers: map[string]bool{}, firstRead: true,
		promoteUntil: time.Now().Add(2 * time.Minute)}
	theTray = t
	t.chat = startTrayChat(func(from, text string) {
		if len(text) > 120 {
			text = string([]rune(text)[:100]) + "…"
		}
		t.balloon("Message from "+from, text)
	})
	tbName, _ := windows.UTF16PtrFromString("TaskbarCreated")
	r, _, _ := pRegisterWindowMsg.Call(uintptr(unsafe.Pointer(tbName)))
	t.taskbarMsg = uint32(r)

	cls, _ := windows.UTF16PtrFromString("RemoraTrayWindow")
	var hinst windows.Handle
	windows.GetModuleHandleEx(0, nil, &hinst)
	wc := wndClassEx{LpfnWndProc: windows.NewCallback(trayWndProc), HInstance: uintptr(hinst), LpszClassName: cls}
	wc.CbSize = uint32(unsafe.Sizeof(wc))
	if r, _, err := pRegisterClassEx.Call(uintptr(unsafe.Pointer(&wc))); r == 0 {
		log.Println("RegisterClassEx:", err)
		return
	}
	title, _ := windows.UTF16PtrFromString("Remora")
	// A hidden top-level window (not message-only) so it receives "TaskbarCreated" when
	// Explorer restarts, and the icon can be put back.
	hwnd, _, err := pCreateWindowEx.Call(0, uintptr(unsafe.Pointer(cls)), uintptr(unsafe.Pointer(title)), 0,
		0, 0, 0, 0, 0, 0, uintptr(hinst), 0)
	if hwnd == 0 {
		log.Println("CreateWindowEx:", err)
		return
	}
	t.hwnd = hwnd
	t.refresh()
	t.addIcon()
	pSetTimer.Call(hwnd, statusTimerID, 2000, 0)

	var m winMsg
	for {
		r, _, _ := pGetMessage.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(r) <= 0 {
			break
		}
		pTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		pDispatchMessage.Call(uintptr(unsafe.Pointer(&m)))
	}
	t.notify(nimDelete, 0)
}

func trayWndProc(hwnd, msg, wparam, lparam uintptr) uintptr {
	t := theTray
	switch {
	case t == nil:
	case msg == wmTimer:
		t.refresh()
		return 0
	case msg == wmTrayMsg:
		if ev := lparam & 0xffff; ev == wmLButtonUp || ev == wmRButtonUp {
			t.showMenu()
		}
		return 0
	case uint32(msg) == t.taskbarMsg && t.taskbarMsg != 0: // Explorer restarted
		t.addIcon()
		return 0
	case msg == wmDestroy:
		pPostQuitMessage.Call(0)
		return 0
	}
	r, _, _ := pDefWindowProc.Call(hwnd, msg, wparam, lparam)
	return r
}

func (t *trayApp) baseData() *notifyIconData {
	d := &notifyIconData{HWnd: t.hwnd, UID: 1}
	d.CbSize = uint32(unsafe.Sizeof(*d))
	return d
}

func (t *trayApp) addIcon() {
	d := t.baseData()
	d.UFlags = nifMessage | nifIcon | nifTip
	d.UCallbackMessage = wmTrayMsg
	d.HIcon = t.icon(t.view.Dot)
	copyUTF16(d.SzTip[:], t.view.Tip)
	pShellNotifyIcon.Call(nimDelete, uintptr(unsafe.Pointer(t.baseData())))
	if r, _, err := pShellNotifyIcon.Call(nimAdd, uintptr(unsafe.Pointer(d))); r == 0 {
		log.Println("Shell_NotifyIcon add:", err)
	}
	t.shownDot = t.view.Dot
}

func (t *trayApp) notify(op uintptr, flags uint32) {
	d := t.baseData()
	d.UFlags = flags
	if flags&nifIcon != 0 {
		d.HIcon = t.icon(t.view.Dot)
	}
	copyUTF16(d.SzTip[:], t.view.Tip)
	pShellNotifyIcon.Call(op, uintptr(unsafe.Pointer(d)))
}

func (t *trayApp) balloon(title, text string) {
	d := t.baseData()
	d.UFlags = nifInfo
	d.DwInfoFlags = niifInfo
	copyUTF16(d.SzInfoTitle[:], title)
	copyUTF16(d.SzInfo[:], text)
	pShellNotifyIcon.Call(nimModify, uintptr(unsafe.Pointer(d)))
}

// icon returns a cached HICON with the given status dot, sized for the notification area.
func (t *trayApp) icon(dot color.NRGBA) uintptr {
	if h, ok := t.icons[dot]; ok {
		return h
	}
	size, _, _ := pGetSystemMetrics.Call(smCxSmIcon)
	if size < 16 || size > 64 {
		size = 16
	}
	png := makeTrayIcon(int(size), dot)
	if len(png) == 0 {
		return 0
	}
	h, _, _ := pCreateIconFromRes.Call(uintptr(unsafe.Pointer(&png[0])), uintptr(len(png)), 1, 0x00030000, size, size, 0)
	if h != 0 {
		t.icons[dot] = h
	}
	return h
}

func (t *trayApp) refresh() {
	st, err := readStatusFile()
	svcState := serviceRunning()
	v := makeTrayView(st, err, svcState, time.Now().UnixMilli())
	changed := v.Tip != t.view.Tip || v.Dot != t.view.Dot
	t.view, t.status = v, st
	if changed && t.hwnd != 0 && !t.firstRead {
		t.notify(nimModify, nifIcon|nifTip)
	}

	// Tell the user when a technician starts viewing this computer.
	now := map[string]bool{}
	if err == nil && st.State == "connected" && time.Now().UnixMilli()-st.Updated < 45_000 {
		for _, n := range st.Viewers {
			now[n] = true
		}
	}
	if !t.firstRead {
		var joined []string
		for n := range now {
			if !t.viewers[n] {
				joined = append(joined, n)
			}
		}
		if len(joined) > 0 {
			t.balloon("Remora", strings.Join(joined, ", ")+" is now connected to this computer.")
		}
	}
	t.viewers = now
	t.firstRead = false

	if time.Now().Before(t.promoteUntil) && promoteTrayIcon() {
		t.promoteUntil = time.Time{}
	}
}

func (t *trayApp) showMenu() {
	menu, _, _ := pCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer pDestroyMenu.Call(menu)
	add := func(flags uintptr, id uintptr, text string) {
		p, _ := windows.UTF16PtrFromString(strings.ReplaceAll(text, "&", "&&"))
		pAppendMenu.Call(menu, flags, id, uintptr(unsafe.Pointer(p)))
	}
	add(mfString|mfGrayed, 100, "Remora")
	pSetMenuDefault.Call(menu, 0, 1) // bold title
	add(mfSeparator, 0, "")
	for i, line := range t.view.Lines {
		add(mfString|mfGrayed, uintptr(101+i), line)
	}
	add(mfSeparator, 0, "")
	add(mfString, menuChat, "Chat with technician")
	add(mfString, menuAbout, "About Remora")

	var pt struct{ X, Y int32 }
	pGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	pSetForeground.Call(t.hwnd) // so the menu closes when clicking elsewhere
	cmd, _, _ := pTrackPopupMenu.Call(menu, tpmRightBtn|tpmBottom|tpmReturnCmd, uintptr(pt.X), uintptr(pt.Y), 0, t.hwnd, 0)
	pPostMessage.Call(t.hwnd, wmNull, 0, 0)
	if cmd == menuChat {
		t.chat.Open()
	}
	if cmd == menuAbout {
		server := firstNonEmpty(t.status.Server, "not connected yet")
		go msgBox(fmt.Sprintf("Remora remote support agent %s\n\nServer: %s\n\nThis computer can be reached by your support team. "+
			"You will see a notification here whenever a technician connects.", version, server), "About Remora", mbOK|mbIconInfo)
	}
}

// serviceRunning reports 1 if the Remora service is running, 0 if not, -1 if unknown.
// Ordinary users may query (not control) service status.
func serviceRunning() int {
	m, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return -1
	}
	defer windows.CloseServiceHandle(m)
	name, _ := windows.UTF16PtrFromString(serviceName)
	s, err := windows.OpenService(m, name, windows.SERVICE_QUERY_STATUS)
	if err != nil {
		return -1
	}
	defer windows.CloseServiceHandle(s)
	var st windows.SERVICE_STATUS
	if err := windows.QueryServiceStatus(s, &st); err != nil {
		return -1
	}
	if st.CurrentState == windows.SERVICE_RUNNING {
		return 1
	}
	return 0
}

// promoteTrayIcon asks Windows 11 to show the icon next to the clock instead of hiding it
// in the "^" overflow, the first time only: if the user has already chosen (the value
// exists), their choice is kept. Returns true once the entry has been found.
func promoteTrayIcon() bool {
	k, err := registry.OpenKey(registry.CURRENT_USER, `Control Panel\NotifyIconSettings`, registry.ENUMERATE_SUB_KEYS)
	if err != nil {
		return true // not Windows 11: nothing to do
	}
	defer k.Close()
	subs, _ := k.ReadSubKeyNames(-1)
	for _, sub := range subs {
		sk, err := registry.OpenKey(k, sub, registry.QUERY_VALUE|registry.SET_VALUE)
		if err != nil {
			continue
		}
		path, _, _ := sk.GetStringValue("ExecutablePath")
		if strings.HasSuffix(strings.ToLower(path), `\remora\remora-agent.exe`) {
			if _, _, err := sk.GetIntegerValue("IsPromoted"); err == registry.ErrNotExist {
				sk.SetDWordValue("IsPromoted", 1)
				log.Println("tray icon promoted next to the clock")
			}
			sk.Close()
			return true
		}
		sk.Close()
	}
	return false
}

func copyUTF16(dst []uint16, s string) {
	u, _ := windows.UTF16FromString(s)
	if len(u) > len(dst) {
		u = u[:len(dst)]
		u[len(u)-1] = 0
	}
	copy(dst, u)
}
