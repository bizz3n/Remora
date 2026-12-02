//go:build windows

package main

import (
	"context"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var (
	pGetLastInputInfo     = user32.NewProc("GetLastInputInfo")
	pGetTickCount64       = kernel32.NewProc("GetTickCount64")
	pGetTickCount         = kernel32.NewProc("GetTickCount")
	pGlobalMemoryStatusEx = kernel32.NewProc("GlobalMemoryStatusEx")
	pGetSysLocaleName     = kernel32.NewProc("GetSystemDefaultLocaleName")
	serialOnce            sync.Once
	biosSerial            string
)

// idleSeconds is the time since the last keyboard or mouse input in the console session.
// The service helper runs inside that session, so this sees the user's input.
func idleSeconds() int64 {
	var li struct{ size, time uint32 }
	li.size = 8
	if r, _, _ := pGetLastInputInfo.Call(uintptr(unsafe.Pointer(&li))); r == 0 {
		return -1
	}
	now, _, _ := pGetTickCount.Call()
	return int64(uint32(now)-li.time) / 1000
}

func regString(root registry.Key, path, name string) string {
	k, err := registry.OpenKey(root, path, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer k.Close()
	v, _, _ := k.GetStringValue(name)
	return cleanSpaces(v)
}

func platformSysinfo(si *Sysinfo) {
	// Machine: DOMAIN\HOST (or WORKGROUP\HOST)
	var buf *uint16
	var st uint32
	if windows.NetGetJoinInformation(nil, &buf, &st) == nil {
		if d := windows.UTF16PtrToString(buf); d != "" {
			si.Machine = strings.ToUpper(d) + `\` + strings.ToUpper(si.Machine)
		}
		windows.NetApiBufferFree((*byte)(unsafe.Pointer(buf)))
	}

	const cv = `SOFTWARE\Microsoft\Windows NT\CurrentVersion`
	if k, err := registry.OpenKey(registry.LOCAL_MACHINE, cv, registry.QUERY_VALUE); err == nil {
		if t, _, err := k.GetIntegerValue("InstallDate"); err == nil && t > 0 {
			si.OSInstalled = int64(t) * 1000
		}
		build, _, _ := k.GetStringValue("CurrentBuild")
		ubr, _, _ := k.GetIntegerValue("UBR")
		maj, _, _ := k.GetIntegerValue("CurrentMajorVersionNumber")
		min, _, _ := k.GetIntegerValue("CurrentMinorVersionNumber")
		if build != "" && maj > 0 {
			ver := strings.Join([]string{strconv.Itoa(int(maj)), strconv.Itoa(int(min)), build}, ".")
			if ubr > 0 {
				ver += "." + strconv.Itoa(int(ubr))
			}
			si.OS = strings.TrimSpace(strings.Split(si.OS, " (build")[0]) + " (" + ver + ")"
		}
		k.Close()
	}
	var loc [85]uint16
	if r, _, _ := pGetSysLocaleName.Call(uintptr(unsafe.Pointer(&loc[0])), 85); r != 0 {
		si.Locale = windows.UTF16ToString(loc[:])
	}

	si.CPU = regString(registry.LOCAL_MACHINE, `HARDWARE\DESCRIPTION\System\CentralProcessor\0`, "ProcessorNameString")

	var ms struct {
		length, load                          uint32
		totalPhys, availPhys                  uint64
		totalPage, availPage                  uint64
		totalVirt, availVirt, availExtVirtual uint64
	}
	ms.length = uint32(unsafe.Sizeof(ms))
	if r, _, _ := pGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&ms))); r != 0 {
		si.MemTotalMB, si.MemAvailMB = int64(ms.totalPhys>>20), int64(ms.availPhys>>20)
	}

	const bios = `HARDWARE\DESCRIPTION\System\BIOS`
	si.Manufacturer = regString(registry.LOCAL_MACHINE, bios, "SystemManufacturer")
	si.Model = regString(registry.LOCAL_MACHINE, bios, "SystemProductName")
	si.Product = regString(registry.LOCAL_MACHINE, bios, "BaseBoardProduct")
	si.Serial = serialNumber()
	si.Description = regString(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Services\LanmanServer\Parameters`, "srvcomment")

	if key := regString(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Control\TimeZoneInformation`, "TimeZoneKeyName"); key != "" {
		if d := regString(registry.LOCAL_MACHINE, cv+`\Time Zones\`+key, "Display"); d != "" {
			si.TimeZone = d
		} else {
			si.TimeZone = key
		}
	}
	if t, _, _ := pGetTickCount64.Call(); t != 0 {
		si.UptimeSec = int64(t) / 1000
	}
	si.LocalAdmin = consoleUserIsAdmin()
}

// serialNumber reads the BIOS serial number (it isn't in the registry), once per process.
func serialNumber() string {
	serialOnce.Do(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
			"(Get-CimInstance -ClassName Win32_BIOS).SerialNumber")
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
		if out, err := cmd.Output(); err == nil {
			biosSerial = cleanSpaces(string(out))
		}
	})
	return biosSerial
}

// consoleUserIsAdmin reports whether the signed-in console user is a member of the local
// Administrators group (counting UAC-filtered membership). nil when nobody is signed in.
func consoleUserIsAdmin() *bool {
	if !inServiceHelper {
		return nil
	}
	var tok windows.Token
	if err := windows.WTSQueryUserToken(windows.WTSGetActiveConsoleSessionId(), &tok); err != nil {
		return nil
	}
	defer tok.Close()
	admins, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return nil
	}
	groups, err := tok.GetTokenGroups()
	if err != nil {
		return nil
	}
	yes := false
	for _, g := range groups.AllGroups() {
		if g.Sid.Equals(admins) {
			yes = true
			break
		}
	}
	return &yes
}
