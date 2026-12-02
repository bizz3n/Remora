//go:build linux

package main

import (
	"bufio"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/jezek/xgb"
	"github.com/jezek/xgb/screensaver"
	"github.com/jezek/xgb/xproto"
)

func readTrim(path string) string {
	b, _ := os.ReadFile(path)
	return cleanSpaces(string(b))
}

func platformSysinfo(si *Sysinfo) {
	if f, err := os.Open("/proc/cpuinfo"); err == nil {
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			if k, v, ok := strings.Cut(sc.Text(), ":"); ok && strings.TrimSpace(k) == "model name" {
				si.CPU = cleanSpaces(v)
				break
			}
		}
		f.Close()
	}
	if f, err := os.Open("/proc/meminfo"); err == nil {
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			fs := strings.Fields(sc.Text())
			if len(fs) >= 2 {
				kb, _ := strconv.ParseInt(fs[1], 10, 64)
				switch fs[0] {
				case "MemTotal:":
					si.MemTotalMB = kb >> 10
				case "MemAvailable:":
					si.MemAvailMB = kb >> 10
				}
			}
		}
		f.Close()
	}
	if up := strings.Fields(readTrim("/proc/uptime")); len(up) > 0 {
		f, _ := strconv.ParseFloat(up[0], 64)
		si.UptimeSec = int64(f)
	}
	const dmi = "/sys/class/dmi/id/"
	si.Manufacturer = readTrim(dmi + "sys_vendor")
	si.Model = readTrim(dmi + "product_name")
	si.Product = readTrim(dmi + "board_name")
	si.Serial = readTrim(dmi + "product_serial") // readable by root only; empty otherwise
	if tz := readTrim("/etc/timezone"); tz != "" {
		si.TimeZone = strings.SplitN(si.TimeZone, " ", 2)[0] + " " + tz
	} else if l, err := filepath.EvalSymlinks("/etc/localtime"); err == nil && strings.Contains(l, "zoneinfo/") {
		si.TimeZone = strings.SplitN(si.TimeZone, " ", 2)[0] + " " + l[strings.Index(l, "zoneinfo/")+9:]
	}
}

// idleSeconds asks the X server (MIT-SCREEN-SAVER extension) how long since the last
// keyboard or mouse input. -1 when unavailable (e.g. Wayland).
func idleSeconds() int64 {
	c, err := xgb.NewConn()
	if err != nil {
		return -1
	}
	defer c.Close()
	if screensaver.Init(c) != nil {
		return -1
	}
	root := xproto.Setup(c).DefaultScreen(c).Root
	r, err := screensaver.QueryInfo(c, xproto.Drawable(root)).Reply()
	if err != nil {
		return -1
	}
	return int64(r.MsSinceUserInput) / 1000
}
