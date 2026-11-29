package main

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"time"
)

type coordinatorProxy struct {
	url       string
	server    *http.Server
	transport *http.Transport
}

func localCoordinator(endpoint *url.URL) bool {
	host, err := netip.ParseAddr(endpoint.Hostname())
	return err == nil && host.IsLoopback() && endpoint.Port() != ""
}

// tsnet cannot set a CA for a single coordinator. Keep its HTTP and Noise
// requests on loopback, and verify the coordinator TLS in this process before
// forwarding them. No fleet service runs through this proxy.
func newCoordinatorProxy(address, trustPEM string) (*coordinatorProxy, error) {
	upstream, err := url.Parse(address)
	roots := x509.NewCertPool()
	if err != nil || !localCoordinator(upstream) || !roots.AppendCertsFromPEM([]byte(trustPEM)) {
		return nil, errors.New("invalid local coordinator trust")
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	transport := &http.Transport{
		DialContext:         (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
		TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots},
		TLSHandshakeTimeout: 5 * time.Second,
		IdleConnTimeout:     30 * time.Second,
	}
	proxy := &httputil.ReverseProxy{
		Rewrite:   func(request *httputil.ProxyRequest) { request.SetURL(upstream) },
		Transport: transport,
		ErrorLog:  log.New(io.Discard, "", 0),
	}
	proxyHandler := http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch {
		case request.Method == http.MethodGet && request.URL.Path == "/key":
			proxy.ServeHTTP(response, request)
		case request.Method == http.MethodPost && request.URL.Path == "/ts2021":
			proxy.ServeHTTP(response, request)
		default:
			http.NotFound(response, request)
		}
	})
	server := &http.Server{
		Handler:           proxyHandler,
		ReadHeaderTimeout: 5 * time.Second,
		MaxHeaderBytes:    16 * 1024,
	}
	go func() { _ = server.Serve(listener) }()
	return &coordinatorProxy{
		url: "http://" + listener.Addr().String(), server: server, transport: transport,
	}, nil
}

func (p *coordinatorProxy) close() {
	_ = p.server.Close()
	p.transport.CloseIdleConnections()
}
