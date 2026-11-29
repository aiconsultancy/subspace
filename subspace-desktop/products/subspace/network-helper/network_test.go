package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"
)

func TestConnectKeepsFleetNetworksSeparate(t *testing.T) {
	address := netip.MustParseAddrPort("10.20.0.4:443")
	var reached []string
	route := func(fleet string) privateRoute {
		return privateRoute{address: address, dial: func(_ context.Context, target netip.AddrPort) (net.Conn, error) {
			if target != address {
				t.Errorf("got target %s, want %s", target, address)
			}
			reached = append(reached, fleet)
			return nil, errors.New("fixture route unavailable")
		}}
	}
	const auth = "Basic fixture"
	handler := forwarder{
		credential: auth,
		targets: map[string]privateRoute{
			"a.example.com:443": route("a"), "b.example.com:443": route("b"),
		},
	}
	for _, probe := range []struct {
		host, credential string
		status           int
	}{
		{"a.example.com:443", "", http.StatusProxyAuthRequired},
		{"a.example.com:443", auth, http.StatusBadGateway},
		{"b.example.com:443", auth, http.StatusBadGateway},
		{"c.example.com:443", auth, http.StatusForbidden},
	} {
		request := httptest.NewRequest(http.MethodConnect, probe.host, nil)
		request.Header.Set("Proxy-Authorization", probe.credential)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != probe.status {
			t.Errorf("%s returned %d, want %d", probe.host, response.Code, probe.status)
		}
	}
	if len(reached) != 2 || reached[0] != "a" || reached[1] != "b" {
		t.Fatalf("requests used unexpected networks: %v", reached)
	}
}

func TestSettingsRejectAnAuthorityInTwoNetworks(t *testing.T) {
	config := settings{
		networkSettings: networkSettings{
			ControlURL: "https://main.example.com", StateDir: "main",
			Targets: map[string]string{"api.example.com:443": "10.20.0.4:443", "irc.example.com:6697": "10.20.0.4:6697"},
		},
		Networks: []networkSettings{{
			ControlURL: "https://other.example.com", StateDir: "other",
			Targets: map[string]string{"stargate.example.com:443": "10.20.0.4:443"},
		}},
		OperatorAuthorities: []string{"stargate.example.com:443"},
	}
	if !config.valid() {
		t.Fatal("distinct origins may reuse the same private address on different networks")
	}
	config.Networks[0].Targets["api.example.com:443"] = "10.20.0.5:443"
	if config.valid() {
		t.Fatal("ambiguous authority was accepted")
	}
}
