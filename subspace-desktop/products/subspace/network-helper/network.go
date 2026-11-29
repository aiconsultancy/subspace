package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/tsnet"
)

type privateRoute struct {
	address netip.AddrPort
	dial    func(context.Context, netip.AddrPort) (net.Conn, error)
}

func addRoutes(routes map[string]privateRoute, targets map[string]string, node *privateNetwork) {
	for authority, target := range targets {
		routes[authority] = privateRoute{address: netip.MustParseAddrPort(target), dial: node.dial}
	}
}

type privateNetwork struct {
	node        *tsnet.Server
	keyFile     string
	controlCA   string
	coordinator *coordinatorProxy
	started     sync.Once
	nodeStarted bool
	startErr    error
	enrolled    sync.Once
	ready       atomic.Bool
}

func newPrivateNetwork(config networkSettings) *privateNetwork {
	return &privateNetwork{
		node: &tsnet.Server{
			ControlURL: config.ControlURL, Dir: config.StateDir, AuthKey: config.AuthKey,
			Hostname: "subspace-desktop",
			UserLogf: func(string, ...any) {},
			Logf:     func(string, ...any) {},
		},
		keyFile:   config.AuthKeyFile,
		controlCA: config.ControlCAPEM,
	}
}

func (n *privateNetwork) join(ctx context.Context) error {
	if n.ready.Load() {
		return nil
	}
	n.started.Do(func() {
		n.startErr = n.start()
	})
	if n.startErr != nil {
		return n.startErr
	}
	if _, err := n.node.Up(ctx); err != nil {
		return errors.New("cannot join the private network")
	}
	n.enrolled.Do(n.removeUsedKey)
	n.ready.Store(true)
	return nil
}

func (n *privateNetwork) start() error {
	if n.controlCA != "" {
		proxy, err := newCoordinatorProxy(n.node.ControlURL, n.controlCA)
		if err != nil {
			return errors.New("cannot configure local Headscale trust")
		}
		n.coordinator = proxy
		n.node.ControlURL = proxy.url
	}
	if err := n.node.Start(); err != nil {
		return errors.New("cannot start embedded network")
	}
	n.nodeStarted = true
	client, err := n.node.LocalClient()
	if err != nil {
		return errors.New("cannot configure embedded network")
	}
	prefs := &ipn.MaskedPrefs{RouteAllSet: true, CorpDNSSet: true, ShieldsUpSet: true}
	prefs.RouteAll = true
	prefs.ShieldsUp = true
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := client.EditPrefs(ctx, prefs); err != nil {
		return errors.New("cannot enable private subnet routes")
	}
	return nil
}

func (n *privateNetwork) removeUsedKey() {
	if n.keyFile == "" || n.node.AuthKey == "" {
		return
	}
	// An operator can leave a replacement key for a later attempt. Leave
	// that file alone if it differs from the key this process loaded.
	if current, err := os.ReadFile(n.keyFile); err == nil && strings.TrimSpace(string(current)) == n.node.AuthKey {
		_ = os.Remove(n.keyFile)
	}
}

func (n *privateNetwork) dial(ctx context.Context, target netip.AddrPort) (net.Conn, error) {
	if err := n.join(ctx); err != nil {
		return nil, err
	}
	dialer := n.node.Sys().Dialer.Get()
	// UserDial can fall back to the host when a private route disappears.
	// These destinations must always use the node's own network stack.
	if !dialer.UseNetstackForIP(target.Addr()) {
		return nil, errors.New("private route unavailable")
	}
	return dialer.NetstackDialTCP(ctx, target)
}

func (n *privateNetwork) close() {
	// A network without a request never starts. Close cannot race its Start.
	n.started.Do(func() {
		n.startErr = net.ErrClosed
	})
	if n.nodeStarted {
		_ = n.node.Close()
	}
	if n.coordinator != nil {
		n.coordinator.close()
	}
}
