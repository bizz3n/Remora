# HelmDesk

Self-hosted, browser-based remote support. Technicians sign in (password + mandatory 2FA)
and view and control Windows, macOS and Linux computers from the browser. Computers join
either **unattended** (an installer from the dashboard) or **attended** (a one-time support
code; the client must click Allow). Everything is recorded in an audit log.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the design, security model and roadmap.

```
server/   Node.js 22 server: API, dashboard, WebSocket relay, SQLite storage
agent/    Go agent for Windows, macOS and Linux (single binary, no runtime needed)
test/     End-to-end test (real X11 desktop on Xvfb)
```

## Run it

Requirements: Node.js 22.13+ (built-in SQLite), Go 1.24+ to build the agents.

```bash
# 1. Build the agents (Windows and Linux cross-compile from any machine)
cd agent
for t in windows/amd64 windows/arm64 linux/amd64 linux/arm64; do
  os=${t%/*}; arch=${t#*/}; ext=; ld="-s -w"
  [ $os = windows ] && ext=.exe && ld="$ld -H windowsgui"
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -ldflags "$ld" -o dist/helmdesk-agent-$os-$arch$ext .
done

# macOS must be built ON a Mac (it uses Apple's CoreGraphics through cgo):
#   CGO_ENABLED=1 GOARCH=arm64 go build -trimpath -ldflags "-s -w" -o dist/helmdesk-agent-darwin-arm64 .
#   CGO_ENABLED=1 GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o dist/helmdesk-agent-darwin-amd64 .

# 2. Start the server
cd ../server && npm install
PUBLIC_URL=https://support.example.com npm start
```

On first start the server prints a password for the user `admin`. Sign in, scan the QR
code with an authenticator app, and you're in.

### Server settings (environment variables)

| Variable | Meaning |
|---|---|
| `PORT` | Listen port (default 8080) |
| `PUBLIC_URL` | The https address clients and agents use. Set this in production |
| `TLS_CERT`, `TLS_KEY` | Serve HTTPS directly. Otherwise put it behind a reverse proxy |
| `TRUST_PROXY=1` | Trust `X-Forwarded-For` / `X-Forwarded-Proto` from your reverse proxy |
| `DATA_DIR` | Where the SQLite database lives (default `./data`) |
| `AGENT_DIR` | Where agent binaries are (default `../agent/dist`) |
| `ADMIN_PASSWORD` | Password for the first `admin` user (otherwise random) |
| `BRAND_NAME` | Name shown in the UI and prompts |

The simplest production setup is a small Linux VM with [Caddy](https://caddyserver.com)
in front (it gets HTTPS certificates automatically):

```
support.example.com {
  reverse_proxy localhost:8080
}
```

Agents refuse plain `http://` servers unless started with `--insecure`, so HTTPS is required
outside of local testing.

## Adding computers

**Unattended (always available):** Installers tab → choose a group, how many computers and
how long the link is valid → Create installer.
- Windows: download and run the .exe. It asks for admin rights once, installs to
  `C:\Program Files\HelmDesk`, and starts at every sign in.
- macOS / Linux: paste the shown command into a terminal (it uses `sudo`). macOS then asks
  for **Screen Recording** and **Accessibility** permission; both are needed.

**Attended (one-time help):** Support sessions tab → Create support code. Send the client
the link (or the 6 digit code for `https://your-server/join`). They download and run the
app, then click **Allow** when it asks. Codes work once and expire after 30 minutes.

## Test

```bash
cd agent && CGO_ENABLED=0 go build -o dist/helmdesk-agent-linux-amd64 .
cd .. && sudo node test/e2e.mjs /tmp/shots   # needs Xvfb and Playwright with Chromium
```

The test signs in with 2FA, creates an installer, installs the Linux agent, watches a real
X11 desktop, clicks and types into it, checks client consent (deny and allow), checks that
install tokens and support codes can't be reused, and checks the audit log.

## Known limits of this first version

- **Video** is JPEG frames over WebSocket through the server (works through any firewall;
  uses more bandwidth than video codecs). WebRTC is the planned upgrade.
- **Primary monitor only.** No clipboard sync, file transfer or chat yet.
- **Windows:** the agent runs in the signed-in user's session (a startup task), so it is not
  reachable at the login screen and can't see UAC prompts. A Windows service with a session
  helper fixes this and is next on the list. One agent per machine: with several users
  signed in at once, the first one's session is shown.
- **macOS:** needs to be built on a Mac, and should be signed and notarized with an Apple
  Developer ID for a smooth install. Not tested yet.
- **Linux:** X11 sessions only. Wayland-only desktops need the PipeWire screen-cast portal.
- **Code signing:** unsigned Windows downloads trigger SmartScreen warnings. Signing will
  require moving the appended config out of the file tail.
- The machine key is stored in a file readable by local users on the machine (the agent
  runs as the signed-in user). The service-based agent will lock this down.
