package main

import (
	"errors"
	"testing"
)

func TestTrayView(t *testing.T) {
	now := int64(1_000_000)
	fresh := func(st AgentStatus) AgentStatus { st.Updated = now - 1000; return st }
	cases := []struct {
		name string
		st   AgentStatus
		err  error
		svc  int
		dot  string
		tip  string
	}{
		{"service stopped", fresh(AgentStatus{State: "connected"}), nil, 0, "red", "Remora: not running"},
		{"no status yet", AgentStatus{}, errors.New("missing"), 1, "amber", "Remora: starting"},
		{"stale", AgentStatus{State: "connected", Updated: now - 60_000}, nil, 1, "amber", "Remora: starting"},
		{"connected", fresh(AgentStatus{State: "connected", Server: "remora.example.com"}), nil, 1, "green", "Remora: connected to remora.example.com"},
		{"viewed", fresh(AgentStatus{State: "connected", Server: "x", Viewers: []string{"ben"}}), nil, -1, "blue", "Remora: ben is connected to this computer"},
		{"offline", fresh(AgentStatus{State: "offline", Server: "x"}), nil, 1, "amber", "Remora: can't reach x, retrying"},
		{"rejected", fresh(AgentStatus{State: "error", Error: "unknown machine"}), nil, 1, "red", "Remora: unknown machine"},
	}
	names := map[any]string{dotGreen: "green", dotAmber: "amber", dotRed: "red", dotBlue: "blue"}
	for _, c := range cases {
		v := makeTrayView(c.st, c.err, c.svc, now)
		if names[v.Dot] != c.dot || v.Tip != c.tip {
			t.Errorf("%s: got %s %q, want %s %q", c.name, names[v.Dot], v.Tip, c.dot, c.tip)
		}
		if len(v.Lines) == 0 {
			t.Errorf("%s: no menu lines", c.name)
		}
	}
}

func TestTrayIcon(t *testing.T) {
	for _, size := range []int{16, 20, 24, 32, 40} {
		if b := makeTrayIcon(size, dotGreen); len(b) < 8 || string(b[1:4]) != "PNG" {
			t.Fatalf("size %d: not a PNG", size)
		}
	}
}

func TestStatusTransitions(t *testing.T) {
	var got []AgentStatus
	old := statusSink
	statusSink = func(s AgentStatus) { got = append(got, s) }
	defer func() { statusSink = old }()
	setStatus("connecting", "https://remora.example.com", "")
	setStatus("connected", "", "")
	setStatusViewers([]string{"ben"})
	setStatus("offline", "", "connection reset")
	last := got[len(got)-1]
	if last.State != "offline" || last.Server != "remora.example.com" || len(last.Viewers) != 0 || last.Error != "connection reset" {
		t.Fatalf("unexpected status %+v", last)
	}
	if got[2].State != "connected" || len(got[2].Viewers) != 1 {
		t.Fatalf("viewers not reported: %+v", got[2])
	}
}
