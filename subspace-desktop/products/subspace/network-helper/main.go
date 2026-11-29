// Subspace's app-owned userspace transport. Standard input carries settings
// from the parent and stays open for the lifetime of the desktop process.
package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"time"
)

type settings struct {
	networkSettings
	Networks            []networkSettings `json:"networks"`
	OperatorAuthorities []string          `json:"operator_authorities"`
}

type networkSettings struct {
	ControlURL   string            `json:"control_url"`
	ControlCAPEM string            `json:"control_ca_pem"`
	StateDir     string            `json:"state_dir"`
	AuthKey      string            `json:"auth_key"`
	AuthKeyFile  string            `json:"auth_key_file"`
	Targets      map[string]string `json:"targets"`
}

type ready struct {
	Address  string `json:"address"`
	Password string `json:"password"`
}

func main() {
	if err := run(); err != nil {
		// The parent shows this stage without echoing join credentials.
		_, _ = io.WriteString(os.Stderr, err.Error()+"\n")
		os.Exit(1)
	}
}

func run() error {
	input := bufio.NewReaderSize(os.Stdin, 64*1024)
	line, err := input.ReadSlice('\n')
	if err != nil {
		return errors.New("cannot read embedded network settings")
	}
	var config settings
	if json.Unmarshal(line, &config) != nil || !config.valid() {
		return errors.New("invalid embedded network settings")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	ctx, parentGone := context.WithCancel(ctx)
	defer parentGone()
	browserRequests := make(chan string, 8)
	go readBrowserRequests(input, browserRequests, parentGone)
	primary := newPrivateNetwork(config.networkSettings)
	defer primary.close()
	join, cancelJoin := context.WithTimeout(ctx, 25*time.Second)
	err = primary.join(join)
	cancelJoin()
	if err != nil {
		return err
	}
	targets := make(map[string]privateRoute)
	addRoutes(targets, config.Targets, primary)
	for _, network := range config.Networks {
		node := newPrivateNetwork(network)
		defer node.close()
		addRoutes(targets, network.Targets, node)
	}

	lis, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return errors.New("cannot open embedded network listener")
	}
	defer lis.Close()
	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return errors.New("cannot create embedded network credentials")
	}
	password := hex.EncodeToString(secret[:])
	if len(config.OperatorAuthorities) != 0 {
		browser, err := newPrivateBrowser(ctx, lis.Addr().String(), password, config.OperatorAuthorities)
		if err != nil {
			return errors.New("cannot configure the private browser")
		}
		defer browser.Close()
		go serveBrowserRequests(ctx, browserRequests, browser)
	}
	handler := forwarder{
		targets:    targets,
		credential: "Basic " + base64.StdEncoding.EncodeToString([]byte("subspace:"+password)),
	}
	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		MaxHeaderBytes:    4096,
	}
	go func() {
		<-ctx.Done()
		_ = server.Close()
	}()
	if err := json.NewEncoder(os.Stdout).Encode(ready{lis.Addr().String(), password}); err != nil {
		return errors.New("cannot report embedded network readiness")
	}
	if err := server.Serve(lis); !errors.Is(err, http.ErrServerClosed) {
		return errors.New("embedded network listener stopped")
	}
	return nil
}

func (s settings) valid() bool {
	if len(s.Targets) < 2 || len(s.Networks) > 15 || len(s.OperatorAuthorities) > 62 {
		return false
	}
	authorities := make(map[string]bool)
	states := make(map[string]bool)
	for _, network := range append([]networkSettings{s.networkSettings}, s.Networks...) {
		if !network.valid() || states[network.StateDir] {
			return false
		}
		states[network.StateDir] = true
		for authority := range network.Targets {
			if authorities[authority] {
				return false
			}
			authorities[authority] = true
		}
	}
	if len(authorities) > 64 {
		return false
	}
	for _, authority := range s.OperatorAuthorities {
		if !authorities[authority] || !strings.HasSuffix(authority, ":443") {
			return false
		}
	}
	return true
}

func (s networkSettings) valid() bool {
	u, err := url.Parse(s.ControlURL)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" ||
		u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
		(u.Path != "" && u.Path != "/") || s.StateDir == "" || len(s.Targets) == 0 {
		return false
	}
	if s.ControlCAPEM != "" && !localCoordinator(u) {
		return false
	}
	for authority, target := range s.Targets {
		host, port, err := net.SplitHostPort(authority)
		addr, targetErr := netip.ParseAddrPort(target)
		if err != nil || host == "" || authority != strings.ToLower(authority) ||
			targetErr != nil || addr.Port() == 0 ||
			port != target[strings.LastIndexByte(target, ':')+1:] {
			return false
		}
	}
	return true
}

func readBrowserRequests(input io.Reader, requests chan<- string, parentGone context.CancelFunc) {
	defer parentGone()
	defer close(requests)
	scanner := bufio.NewScanner(input)
	scanner.Buffer(make([]byte, 4096), 16*1024)
	for scanner.Scan() {
		var command struct {
			OpenURL string `json:"open_url"`
		}
		if json.Unmarshal(scanner.Bytes(), &command) == nil && command.OpenURL != "" {
			select {
			case requests <- command.OpenURL:
			default:
			}
		}
	}
}

func serveBrowserRequests(ctx context.Context, requests <-chan string, browser *privateBrowser) {
	for address := range requests {
		request, cancel := context.WithTimeout(ctx, 25*time.Second)
		if err := browser.Open(request, address); err != nil {
			_, _ = io.WriteString(os.Stderr, "cannot open the private browser\n")
		} else {
			_, _ = io.WriteString(os.Stderr, "private browser loaded the HTTPS page\n")
		}
		cancel()
	}
}

type forwarder struct {
	targets    map[string]privateRoute
	credential string
}

func (f forwarder) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodConnect {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Proxy-Authorization")), []byte(f.credential)) != 1 {
		w.Header().Set("Proxy-Authenticate", "Basic realm=\"Subspace\"")
		w.WriteHeader(http.StatusProxyAuthRequired)
		return
	}
	target, allowed := f.targets[strings.ToLower(r.Host)]
	if !allowed {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	peer, err := target.dial(ctx, target.address)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	defer peer.Close()
	conn, buffered, err := http.NewResponseController(w).Hijack()
	if err != nil {
		return
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Time{})
	if _, err := buffered.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil || buffered.Flush() != nil {
		return
	}
	done := make(chan struct{})
	go func() {
		_, _ = io.Copy(peer, buffered)
		closeWrite(peer)
		close(done)
	}()
	_, _ = io.Copy(conn, peer)
	_ = conn.Close()
	<-done
}

func closeWrite(conn net.Conn) {
	if stream, ok := conn.(interface{ CloseWrite() error }); ok {
		_ = stream.CloseWrite()
	} else {
		_ = conn.Close()
	}
}
