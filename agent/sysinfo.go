package main

import (
	"net"
	"os"
	"runtime"
	"strings"
	"time"
)

// Sysinfo is what the dashboard shows on a computer's details page. Fields that a
// platform can't provide are left empty and hidden in the dashboard.
type Sysinfo struct {
	Machine      string `json:"machine,omitempty"`      // DOMAIN\HOST or host name
	OS           string `json:"os,omitempty"`           // full name and build
	OSInstalled  int64  `json:"osInstalled,omitempty"`  // unix ms
	Locale       string `json:"locale,omitempty"`       // e.g. en-US
	CPU          string `json:"cpu,omitempty"`          // processor model
	CPUThreads   int    `json:"cpuThreads,omitempty"`   // logical processors
	Arch         string `json:"arch,omitempty"`         // amd64, arm64
	MemTotalMB   int64  `json:"memTotalMB,omitempty"`   // physical memory
	MemAvailMB   int64  `json:"memAvailMB,omitempty"`   // available now
	Manufacturer string `json:"manufacturer,omitempty"` // system manufacturer
	Model        string `json:"model,omitempty"`        // system model
	Product      string `json:"product,omitempty"`      // board / product name
	Serial       string `json:"serial,omitempty"`       // serial number
	Description  string `json:"description,omitempty"`  // computer description
	PrivateIP    string `json:"privateIP,omitempty"`    // address used to reach the server
	MAC          string `json:"mac,omitempty"`          // of that network adapter
	TimeZone     string `json:"timeZone,omitempty"`     // display name
	UptimeSec    int64  `json:"uptimeSec,omitempty"`    // since boot
	User         string `json:"user,omitempty"`         // signed-in user
	LocalAdmin   *bool  `json:"localAdmin,omitempty"`   // signed-in user is a local admin
	IdleSec      int64  `json:"idleSec"`                // since last keyboard/mouse input, -1 unknown
	AgentVersion string `json:"agentVersion"`
}

func collectSysinfo() Sysinfo {
	host, _ := os.Hostname()
	si := Sysinfo{
		Machine:      host,
		OS:           osDescription(),
		CPUThreads:   runtime.NumCPU(),
		Arch:         runtime.GOARCH,
		User:         consoleUserName(),
		IdleSec:      idleSeconds(),
		AgentVersion: version,
	}
	si.PrivateIP, si.MAC = primaryAddress()
	name, off := time.Now().Zone()
	si.TimeZone = utcOffset(off) + " " + name
	platformSysinfo(&si) // fills in or overrides what the platform knows better
	return si
}

func utcOffset(sec int) string {
	sign := "+"
	if sec < 0 {
		sign, sec = "-", -sec
	}
	return "(UTC" + sign + pad2(sec/3600) + ":" + pad2(sec%3600/60) + ")"
}

func pad2(n int) string { return string([]byte{byte('0' + n/10%10), byte('0' + n%10)}) }

// primaryAddress returns the local IPv4 address the machine uses for outbound traffic and
// the MAC address of that adapter. No packet is sent: a UDP "connect" only picks a route.
func primaryAddress() (ip, mac string) {
	c, err := net.Dial("udp4", "192.0.2.1:9") // TEST-NET-1, never routed anywhere real
	if err != nil {
		return "", ""
	}
	local := c.LocalAddr().(*net.UDPAddr).IP
	c.Close()
	ip = local.String()
	ifaces, _ := net.Interfaces()
	for _, ifc := range ifaces {
		addrs, _ := ifc.Addrs()
		for _, a := range addrs {
			if n, ok := a.(*net.IPNet); ok && n.IP.Equal(local) {
				return ip, strings.ToUpper(ifc.HardwareAddr.String())
			}
		}
	}
	return ip, ""
}

func cleanSpaces(s string) string { return strings.Join(strings.Fields(s), " ") }
