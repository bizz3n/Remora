//go:build darwin

package main

import (
	"os/exec"
	"strconv"
	"strings"
	"time"
)

func sysctl(name string) string {
	out, err := exec.Command("sysctl", "-n", name).Output()
	if err != nil {
		return ""
	}
	return cleanSpaces(string(out))
}

func platformSysinfo(si *Sysinfo) {
	si.CPU = sysctl("machdep.cpu.brand_string")
	if b, err := strconv.ParseInt(sysctl("hw.memsize"), 10, 64); err == nil {
		si.MemTotalMB = b >> 20
	}
	si.Manufacturer = "Apple"
	si.Model = sysctl("hw.model")
	// kern.boottime: "{ sec = 1700000000, usec = 0 } Mon Nov ..."
	if bt := sysctl("kern.boottime"); strings.Contains(bt, "sec = ") {
		f := strings.TrimSuffix(strings.Fields(strings.SplitN(bt, "sec = ", 2)[1])[0], ",")
		if sec, err := strconv.ParseInt(f, 10, 64); err == nil {
			si.UptimeSec = int64(time.Since(time.Unix(sec, 0)).Seconds())
		}
	}
}

// idleSeconds reads the HID idle time from the I/O registry.
func idleSeconds() int64 {
	out, err := exec.Command("ioreg", "-c", "IOHIDSystem", "-d", "4").Output()
	if err != nil {
		return -1
	}
	for _, line := range strings.Split(string(out), "\n") {
		if i := strings.Index(line, `"HIDIdleTime" = `); i >= 0 {
			if ns, err := strconv.ParseInt(strings.TrimSpace(line[i+16:]), 10, 64); err == nil {
				return ns / 1e9
			}
		}
	}
	return -1
}
