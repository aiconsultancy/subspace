package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const browserFixturePublicHost = "asset.example.invalid"

// Opt in with SUBSPACE_TEST_CHROME set to the Chrome executable. This uses a
// dedicated headless process, a synthetic pinned certificate, and loopback
// servers only. It never opens the operator's Chrome profile.
func TestPrivateBrowserWithChrome(t *testing.T) {
	binary := os.Getenv("SUBSPACE_TEST_CHROME")
	if binary == "" {
		t.Skip("set SUBSPACE_TEST_CHROME to run a dedicated headless Chrome")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	tlsServer := fixtureTLS(t)
	private := net.JoinHostPort(browserFixtureHost, tlsServer.port)
	password := strings.Repeat("a", 64)
	proxy, challenges, tunnels, wrongRoutes := fixtureCONNECT(t, private, tlsServer.address, password)
	browser, err := newPrivateBrowser(ctx, proxy, password, []string{private})
	if err != nil {
		t.Fatal(err)
	}
	profile := t.TempDir()
	args := append([]string{
		"--headless",
		"--ignore-certificate-errors-spki-list=" + tlsServer.pin,
		"--host-resolver-rules=MAP " + browserFixturePublicHost + " 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
	}, chromeArgs(profile, browser.routes, proxy)...)
	proc, err := startChromeProcess(exec.CommandContext(ctx, binary, args...), profile, browser)
	if err != nil {
		t.Fatal(err)
	}
	browser.active = proc
	defer browser.Close()
	if err := proc.session.watch(ctx); err != nil {
		t.Fatal(err)
	}
	if err := browser.Open(ctx, "https://"+private+"/pilot"); err != nil {
		t.Fatalf("Chrome navigation failed: %v (proxy challenges %d, authenticated tunnels %d)", err, challenges.Load(), tunnels.Load())
	}
	if _, err := browser.routes.target("https://" + net.JoinHostPort(browserFixturePublicHost, tlsServer.port) + "/"); err == nil {
		t.Fatal("outside origin was accepted as a private link")
	}
	waitForFixtureRequest(t, ctx, tlsServer.private)
	waitForFixtureRequest(t, ctx, tlsServer.public)
	if challenges.Load() == 0 || tunnels.Load() == 0 || wrongRoutes.Load() != 0 {
		t.Fatalf("expected only authenticated private CONNECTs; challenges %d, tunnels %d, unrelated proxy requests %d",
			challenges.Load(), tunnels.Load(), wrongRoutes.Load())
	}
}

type browserTLSFixture struct {
	address, port, pin string
	private, public    <-chan *http.Request
}

func fixtureTLS(t *testing.T) browserTLSFixture {
	t.Helper()
	private, public := make(chan *http.Request, 4), make(chan *http.Request, 4)
	port := ""
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.Host, browserFixtureHost+":") && r.URL.Path == "/pilot":
			private <- r
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprintf(w, `<!doctype html><title>Subspace browser fixture</title><iframe src="https://%s:%s/asset"></iframe>`, browserFixturePublicHost, port)
		case strings.HasPrefix(r.Host, browserFixturePublicHost+":") && r.URL.Path == "/asset":
			public <- r
			w.Header().Set("Content-Type", "text/plain")
			_, _ = fmt.Fprintln(w, "public asset fixture")
		default:
			http.NotFound(w, r)
		}
	}))
	address := server.Listener.Addr().String()
	_, port, _ = net.SplitHostPort(address)
	cert, pin := fixtureCertificate(t)
	server.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	server.StartTLS()
	t.Cleanup(server.Close)
	return browserTLSFixture{address: address, port: port, pin: pin, private: private, public: public}
}

func fixtureCertificate(t *testing.T) (tls.Certificate, string) {
	t.Helper()
	privateKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	leaf := &x509.Certificate{
		SerialNumber: big.NewInt(1), NotBefore: now.Add(-time.Minute), NotAfter: now.Add(time.Minute),
		DNSNames: []string{browserFixtureHost, browserFixturePublicHost},
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, leaf, leaf, &privateKey.PublicKey, privateKey)
	if err != nil {
		t.Fatal(err)
	}
	key, err := x509.MarshalPKIXPublicKey(&privateKey.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(key)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: privateKey}, base64.StdEncoding.EncodeToString(hash[:])
}

func fixtureCONNECT(t *testing.T, authority, address, password string) (string, *atomic.Int32, *atomic.Int32, *atomic.Int32) {
	t.Helper()
	var challenged, forwarded, wrong atomic.Int32
	basic := "Basic " + base64.StdEncoding.EncodeToString([]byte("subspace:"+password))
	route := privateRoute{
		address: netip.MustParseAddrPort(address),
		dial: func(ctx context.Context, target netip.AddrPort) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", target.String())
		},
	}
	proxy := forwarder{targets: map[string]privateRoute{authority: route}, credential: basic}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != authority {
			wrong.Add(1)
		}
		if r.Header.Get("Proxy-Authorization") == basic {
			forwarded.Add(1)
		} else {
			challenged.Add(1)
		}
		proxy.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	return server.Listener.Addr().String(), &challenged, &forwarded, &wrong
}

func waitForFixtureRequest(t *testing.T, ctx context.Context, observed <-chan *http.Request) {
	t.Helper()
	select {
	case request := <-observed:
		if request.Header.Get("Proxy-Authorization") != "" || request.Header.Get("Authorization") != "" {
			t.Fatal("the local proxy credential leaked to a site")
		}
	case <-ctx.Done():
		t.Fatal("the site did not receive the expected TLS request")
	}
}
