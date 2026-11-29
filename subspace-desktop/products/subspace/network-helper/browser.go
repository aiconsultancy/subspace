// The private browser uses a separate Chrome profile and a DevTools pipe.
package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	chromeExecutable = "Google Chrome.app/Contents/MacOS/Google Chrome"
	proxyRealm       = "Subspace"
)

type privateBrowser struct {
	ctx     context.Context
	address string
	routes  browserRoutes
	secret  string
	mu      sync.Mutex
	active  *chromeProcess
	closed  bool
}

func newPrivateBrowser(ctx context.Context, address, password string, allowedAuthorities []string) (*privateBrowser, error) {
	proxy, err := netip.ParseAddrPort(address)
	if err != nil || !proxy.Addr().IsLoopback() || !proxy.Addr().Is4() || proxy.Port() == 0 ||
		len(password) != 64 || strings.ContainsFunc(password, func(c rune) bool {
		return !strings.ContainsRune("0123456789abcdef", c)
	}) {
		return nil, errors.New("invalid private browser proxy")
	}
	routes, err := newBrowserRoutes(allowedAuthorities)
	if err != nil {
		return nil, err
	}
	return &privateBrowser{ctx: ctx, address: proxy.String(), routes: routes, secret: password}, nil
}

func (b *privateBrowser) Open(ctx context.Context, rawURL string) error {
	target, err := b.routes.target(rawURL)
	if err != nil {
		return err
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed || b.ctx.Err() != nil || ctx.Err() != nil {
		return errors.New("private browser is unavailable")
	}
	if b.active != nil && !b.active.running() {
		b.active.stop()
		b.active = nil
	}
	if b.active == nil {
		b.active, err = b.start(ctx)
		if err != nil {
			return err
		}
	}
	return b.active.session.open(ctx, target)
}

func (b *privateBrowser) Close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.closed = true
	if b.active != nil {
		b.active.stop()
		b.active = nil
	}
}

type chromeProcess struct {
	cmd     *exec.Cmd
	session *chromeSession
	exited  chan struct{}
}

func (b *privateBrowser) start(ctx context.Context) (*chromeProcess, error) {
	binary, err := findChrome()
	if err != nil {
		return nil, err
	}
	profile, err := os.MkdirTemp("", "subspace-private-chrome-")
	if err != nil {
		return nil, errors.New("could not create the private browser profile")
	}
	args := chromeArgs(profile, b.routes, b.address)
	cmd := exec.CommandContext(b.ctx, binary, args...)
	proc, err := startChromeProcess(cmd, profile, b)
	if err != nil {
		_ = os.RemoveAll(profile)
		return nil, err
	}
	if err := proc.session.watch(ctx); err != nil {
		proc.stop()
		return nil, err
	}
	return proc, nil
}

func startChromeProcess(cmd *exec.Cmd, profile string, b *privateBrowser) (*chromeProcess, error) {
	chromeRead, parentWrite, err := os.Pipe()
	if err != nil {
		return nil, errors.New("could not open private browser command pipe")
	}
	defer chromeRead.Close()
	parentRead, chromeWrite, err := os.Pipe()
	if err != nil {
		_ = parentWrite.Close()
		return nil, errors.New("could not open private browser response pipe")
	}
	defer chromeWrite.Close()
	// Chrome reads FD 3 and writes FD 4. Nothing listens on a debug port.
	cmd.ExtraFiles = []*os.File{chromeRead, chromeWrite}
	if err := cmd.Start(); err != nil {
		_ = parentWrite.Close()
		_ = parentRead.Close()
		return nil, errors.New("could not open Google Chrome")
	}
	pipe := newChromePipe(parentRead, parentWrite)
	session := newChromeSession(b.ctx, pipe, b.address, b.secret, b.routes)
	proc := &chromeProcess{cmd: cmd, session: session, exited: make(chan struct{})}
	go pipe.listen(session.event)
	go proc.wait(profile)
	return proc, nil
}

func (p *chromeProcess) wait(profile string) {
	_ = p.cmd.Wait()
	p.session.pipe.close()
	_ = os.RemoveAll(profile)
	close(p.exited)
}

func (p *chromeProcess) running() bool {
	select {
	case <-p.session.pipe.done:
		return false
	default:
		return true
	}
}

func (p *chromeProcess) stop() {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_ = p.session.pipe.call(ctx, "", "Browser.close", nil, nil)
	p.session.pipe.close()
	select {
	case <-p.exited:
	case <-ctx.Done():
		_ = p.cmd.Process.Kill()
		<-p.exited
	}
}

func findChrome() (string, error) {
	if runtime.GOOS != "darwin" {
		return "", errors.New("the private browser requires Google Chrome on macOS")
	}
	dirs := []string{"/Applications"}
	if home, err := os.UserHomeDir(); err == nil {
		dirs = append(dirs, filepath.Join(home, "Applications"))
	}
	for _, dir := range dirs {
		path := filepath.Join(dir, chromeExecutable)
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Mode()&0111 != 0 {
			return path, nil
		}
	}
	return "", errors.New("install Google Chrome to open a private link")
}

type browserRoutes []string

func newBrowserRoutes(authorities []string) (browserRoutes, error) {
	routes := make(browserRoutes, 0, len(authorities))
	for _, value := range authorities {
		host, port, err := net.SplitHostPort(value)
		if err != nil {
			return nil, errors.New("invalid private browser destination")
		}
		candidate, err := url.Parse("https://" + value)
		number, portErr := strconv.ParseUint(port, 10, 16)
		if err != nil || candidate.Hostname() != host || candidate.User != nil ||
			candidate.Path != "" || candidate.RawQuery != "" || candidate.Fragment != "" ||
			portErr != nil || number == 0 || strconv.FormatUint(number, 10) != port ||
			!browserRouteHost(host) {
			return nil, errors.New("invalid private browser destination")
		}
		routes = append(routes, browserOrigin(candidate))
	}
	sort.Strings(routes)
	return routes, nil
}

func browserRouteHost(host string) bool {
	lower := strings.ToLower(host)
	if ip, err := netip.ParseAddr(host); err == nil {
		ip = ip.Unmap()
		return ip.Zone() == "" && !ip.IsLoopback() && !ip.IsUnspecified() && !ip.IsLinkLocalUnicast()
	}
	// Chrome bypasses PAC for localhost and link-local IP literals.
	return lower != "" && lower != "localhost" && !strings.HasSuffix(lower, ".localhost") &&
		!strings.HasSuffix(lower, ".") && strings.Contains(lower, ".") &&
		!strings.ContainsFunc(lower, func(c rune) bool {
			return !strings.ContainsRune("abcdefghijklmnopqrstuvwxyz0123456789.-", c)
		})
}

func browserOrigin(target *url.URL) string {
	host := strings.ToLower(target.Hostname())
	if port := target.Port(); port != "" && port != "443" {
		return "https://" + net.JoinHostPort(host, port)
	}
	if strings.Contains(host, ":") {
		return "https://[" + host + "]"
	}
	return "https://" + host
}

func (r browserRoutes) target(rawURL string) (string, error) {
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil ||
		parsed.Opaque != "" || !r.contains(browserOrigin(parsed)) {
		return "", errors.New("link is outside the configured private browser origins")
	}
	return parsed.String(), nil
}

func (r browserRoutes) contains(origin string) bool {
	i := sort.SearchStrings(r, origin)
	return i < len(r) && r[i] == origin
}

func chromeArgs(profile string, routes browserRoutes, address string) []string {
	origins := make([]string, 0, len(routes))
	for _, origin := range routes {
		origins = append(origins, origin+"/")
	}
	// Chromium passes HTTPS origins to PAC with the path removed. Omitting
	// DIRECT from the private route makes proxy outages fail closed.
	entries, _ := json.Marshal(origins)
	destination, _ := json.Marshal("PROXY " + address)
	script := "function FindProxyForURL(url, host) {\n" +
		"  return " + string(entries) + ".indexOf(url) >= 0 ? " + string(destination) + " : 'DIRECT';\n}"
	pac := base64.StdEncoding.EncodeToString([]byte(script))
	return []string{
		"--user-data-dir=" + profile,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-background-networking",
		"--disable-sync",
		"--remote-debugging-pipe",
		"--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64," + pac,
		"about:blank",
	}
}
