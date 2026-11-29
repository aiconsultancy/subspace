// fleet-gateway serves private fleet HTTP services behind the overlay node's TCP forwarding.
// Its listener and upstreams are local. Fleet ACLs control access to the overlay listener.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"time"
)

type config struct {
	Listen      string             `json:"listen"`
	Certificate string             `json:"certificate"`
	PrivateKey  string             `json:"private_key"`
	Services    map[string]service `json:"services"`
}

type service struct {
	Kind       string `json:"kind"`
	Upstream   string `json:"upstream"`
	BearerFile string `json:"bearer_file"`
}

func main() {
	if len(os.Args) != 2 {
		log.Fatal("Usage: subspace-fleet-gateway CONFIG_JSON")
	}
	file, err := os.Open(os.Args[1])
	if err != nil {
		log.Fatal("Could not open the gateway configuration")
	}
	decoder := json.NewDecoder(io.LimitReader(file, 64<<10))
	decoder.DisallowUnknownFields()
	var cfg config
	err = decoder.Decode(&cfg)
	if err == nil && !errors.Is(decoder.Decode(new(any)), io.EOF) {
		err = errors.New("trailing configuration")
	}
	file.Close()
	if err != nil || !loopback(cfg.Listen) || cfg.Certificate == "" || cfg.PrivateKey == "" {
		log.Fatal("Invalid local gateway configuration")
	}
	handler, err := cfg.handler()
	if err != nil {
		log.Fatal(err)
	}
	server := &http.Server{
		Addr: cfg.Listen, Handler: handler,
		ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 90 * time.Second,
		ErrorLog: log.New(io.Discard, "", 0),
	}
	if err := server.ListenAndServeTLS(cfg.Certificate, cfg.PrivateKey); err != nil {
		log.Fatal("Could not serve the private HTTPS gateway")
	}
}

func loopback(address string) bool {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return false
	}
	ip, err := netip.ParseAddr(host)
	number, portErr := strconv.ParseUint(port, 10, 16)
	return err == nil && ip.IsLoopback() && portErr == nil && number != 0
}

func (cfg config) handler() (http.Handler, error) {
	if len(cfg.Services) == 0 {
		return nil, errors.New("The private gateway needs at least one service")
	}
	services := make(map[string]http.Handler, len(cfg.Services))
	for host, service := range cfg.Services {
		parsed, err := url.Parse("https://" + host)
		if err != nil || parsed.Hostname() != host || parsed.Host != host || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" || strings.ToLower(host) != host || !strings.Contains(host, ".") {
			return nil, errors.New("Each private gateway service needs an exact HTTPS hostname")
		}
		handler, err := service.handler()
		if err != nil {
			return nil, fmt.Errorf("Invalid private gateway service: %w", err)
		}
		services[host] = handler
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := strings.ToLower(strings.TrimSuffix(r.Host, ":443"))
		handler := services[host]
		if handler == nil || r.TLS == nil || !strings.EqualFold(host, r.TLS.ServerName) {
			http.Error(w, "Unknown fleet service", http.StatusMisdirectedRequest)
			return
		}
		handler.ServeHTTP(w, r)
	}), nil
}

func (s service) handler() (http.Handler, error) {
	upstream, err := url.Parse(s.Upstream)
	if err != nil || upstream.Scheme != "http" || !loopback(upstream.Host) || upstream.User != nil ||
		(upstream.Path != "" && upstream.Path != "/") || upstream.RawQuery != "" || upstream.Fragment != "" {
		return nil, errors.New("service upstream must be a loopback HTTP origin")
	}
	switch s.Kind {
	case "subspace-api", "stargate", "agentsview":
	default:
		return nil, errors.New("unknown service type")
	}
	if (s.Kind == "stargate" && s.BearerFile == "") || (s.Kind == "subspace-api" && s.BearerFile != "") {
		return nil, errors.New("unexpected service credential setting")
	}
	var bearer string
	if s.BearerFile != "" {
		value, err := readBearer(s.BearerFile)
		if err != nil {
			return nil, err
		}
		bearer = value
	}
	// A loopback service must stay local regardless of the gateway's environment.
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = (&net.Dialer{Timeout: 5 * time.Second}).DialContext
	transport.ResponseHeaderTimeout = 20 * time.Second
	proxy := &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(upstream)
			if s.Kind != "subspace-api" {
				r.Out.Header.Del("Authorization")
				r.Out.Header.Del("Cookie")
				r.Out.Header.Del("X-Api-Key")
				if bearer != "" {
					r.Out.Header.Set("Authorization", "Bearer "+bearer)
				}
			}
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "Fleet service unavailable", http.StatusBadGateway)
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		clean := path.Clean(r.URL.Path)
		if !s.admits(clean, r.Method) {
			http.NotFound(w, r)
			return
		}
		// Forward the same canonical path on which the service policy decided.
		request := r.Clone(r.Context())
		request.URL.Path, request.URL.RawPath = clean, ""
		if strings.HasSuffix(r.URL.Path, "/") && clean != "/" {
			request.URL.Path += "/"
		}
		proxy.ServeHTTP(w, request)
	}), nil
}

func (s service) admits(clean, method string) bool {
	if s.Kind == "subspace-api" {
		return strings.HasPrefix(clean, "/api/v1/") &&
			clean != "/api/v1/auth/dev" && !strings.HasPrefix(clean, "/api/v1/auth/dev/")
	}
	if method != http.MethodGet && method != http.MethodHead && method != http.MethodOptions {
		return false
	}
	return s.Kind == "agentsview" || strings.HasPrefix(clean, "/api/v1/")
}

func readBearer(filename string) (string, error) {
	const invalid = "the server credential must be a private file with one bearer value"
	file, err := os.Open(filename)
	if err != nil {
		return "", errors.New(invalid)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 4096 {
		return "", errors.New(invalid)
	}
	content, err := io.ReadAll(io.LimitReader(file, 4097))
	bearer := strings.TrimSpace(string(content))
	if err != nil || len(bearer) == 0 || len(content) > 4096 || strings.IndexFunc(bearer, func(r rune) bool { return r < 33 || r > 126 }) >= 0 {
		return "", errors.New(invalid)
	}
	return bearer, nil
}
