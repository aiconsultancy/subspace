package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"sync"
)

const chromeAuthLimit = 512

type chromeSession struct {
	ctx     context.Context
	pipe    *chromePipe
	address string
	secret  string
	routes  browserRoutes

	mu      sync.Mutex
	targets map[string]*chromeTarget
	loads   map[string]*chromeLoad

	// Only the pipe's single event reader touches authentication attempts.
	attempted map[string]struct{}
}

type chromeTarget struct {
	ready   chan struct{}
	session string
	err     error
}

type chromeDocument struct {
	Frame  string `json:"frameId"`
	Loader string `json:"loaderId"`
}

type chromeLoad struct {
	mu       sync.Mutex
	observed map[chromeDocument]struct{}
	updated  chan struct{}
}

type targetAttached struct {
	Session    string `json:"sessionId"`
	Waiting    bool   `json:"waitingForDebugger"`
	TargetInfo struct {
		ID   string `json:"targetId"`
		Type string `json:"type"`
	} `json:"targetInfo"`
}

type requestPaused struct {
	ID string `json:"requestId"`
}

type requestAuth struct {
	ID      string `json:"requestId"`
	Request struct {
		URL string `json:"url"`
	} `json:"request"`
	Challenge struct {
		Source string `json:"source"`
		Origin string `json:"origin"`
		Scheme string `json:"scheme"`
		Realm  string `json:"realm"`
	} `json:"authChallenge"`
}

type authReply struct {
	Action   string `json:"response"`
	Username string `json:"username,omitempty"`
	Password string `json:"password,omitempty"`
}

func newChromeSession(ctx context.Context, pipe *chromePipe, address, secret string, routes browserRoutes) *chromeSession {
	return &chromeSession{
		ctx: ctx, pipe: pipe, address: address, secret: secret, routes: routes,
		targets: make(map[string]*chromeTarget), loads: make(map[string]*chromeLoad),
		attempted: make(map[string]struct{}),
	}
}

func (s *chromeSession) watch(ctx context.Context) error {
	return s.pipe.call(ctx, "", "Target.setAutoAttach", autoAttach("page"), nil)
}

func autoAttach(targetType string) map[string]any {
	return map[string]any{
		"autoAttach": true, "flatten": true, "waitForDebuggerOnStart": true,
		"filter": []map[string]any{{"type": targetType}, {"exclude": true}},
	}
}

func (s *chromeSession) open(ctx context.Context, targetURL string) error {
	ctx, cancel := context.WithTimeout(ctx, chromeCommandTimeout)
	defer cancel()
	var target struct {
		ID string `json:"targetId"`
	}
	if err := s.pipe.call(ctx, "", "Target.createTarget", map[string]string{"url": "about:blank"}, &target); err != nil {
		return err
	}
	if target.ID == "" {
		return errors.New("private browser did not create a tab")
	}
	page := s.target(target.ID)
	select {
	case <-page.ready:
	case <-ctx.Done():
		return errors.New("private browser did not configure the new tab")
	case <-s.pipe.done:
		return errors.New("private browser closed")
	}
	if page.err != nil {
		return page.err
	}
	return s.navigate(ctx, page.session, target.ID, targetURL)
}

func (s *chromeSession) navigate(ctx context.Context, session, targetID, targetURL string) error {
	load := &chromeLoad{observed: make(map[chromeDocument]struct{}), updated: make(chan struct{}, 1)}
	s.trackLoad(session, load)
	defer s.trackLoad(session, nil)
	if err := s.pipe.call(ctx, session, "Page.enable", nil, nil); err != nil {
		return err
	}
	if err := s.pipe.call(ctx, session, "Page.setLifecycleEventsEnabled", map[string]bool{"enabled": true}, nil); err != nil {
		return err
	}
	if err := s.pipe.call(ctx, "", "Target.activateTarget", map[string]string{"targetId": targetID}, nil); err != nil {
		return err
	}
	var navigated struct {
		chromeDocument
		ErrorText string `json:"errorText"`
	}
	if err := s.pipe.call(ctx, session, "Page.navigate", map[string]string{"url": targetURL}, &navigated); err != nil {
		return err
	}
	if navigated.ErrorText != "" {
		return chromeNavigationError(navigated.ErrorText)
	}
	if navigated.Frame == "" || navigated.Loader == "" {
		return errors.New("Chrome did not open a private document")
	}
	return load.wait(ctx, s.pipe.done, navigated.chromeDocument)
}

func (s *chromeSession) trackLoad(session string, load *chromeLoad) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if load == nil {
		delete(s.loads, session)
	} else {
		s.loads[session] = load
	}
}

func (s *chromeSession) recordLoad(session string, raw json.RawMessage) {
	var event struct {
		chromeDocument
		Name string `json:"name"`
	}
	if json.Unmarshal(raw, &event) != nil || event.Name != "load" ||
		event.Frame == "" || event.Loader == "" {
		return
	}
	s.mu.Lock()
	load := s.loads[session]
	s.mu.Unlock()
	if load != nil {
		load.record(event.chromeDocument)
	}
}

func (load *chromeLoad) record(document chromeDocument) {
	load.mu.Lock()
	load.observed[document] = struct{}{}
	load.mu.Unlock()
	select {
	case load.updated <- struct{}{}:
	default:
	}
}

func (load *chromeLoad) wait(ctx context.Context, closed <-chan struct{}, document chromeDocument) error {
	for {
		load.mu.Lock()
		_, ready := load.observed[document]
		load.mu.Unlock()
		if ready {
			return nil
		}
		select {
		case <-load.updated:
		case <-ctx.Done():
			return errors.New("Chrome did not finish loading the private document")
		case <-closed:
			return errors.New("private browser closed")
		}
	}
}

func chromeNavigationError(detail string) error {
	code, ok := strings.CutPrefix(detail, "net::ERR_")
	if ok && code != "" && len(code) < 80 && !strings.ContainsFunc(code, func(c rune) bool {
		return (c < 'A' || c > 'Z') && (c < '0' || c > '9') && c != '_'
	}) {
		return fmt.Errorf("Chrome could not open the private destination (ERR_%s)", code)
	}
	return errors.New("Chrome could not open the private destination")
}

func (s *chromeSession) target(id string) *chromeTarget {
	s.mu.Lock()
	defer s.mu.Unlock()
	target := s.targets[id]
	if target == nil {
		target = &chromeTarget{ready: make(chan struct{})}
		s.targets[id] = target
	}
	return target
}

func (s *chromeSession) event(message chromeMessage) {
	switch message.Method {
	case "Page.lifecycleEvent":
		s.recordLoad(message.Session, message.Params)
	case "Target.attachedToTarget":
		var attached targetAttached
		if json.Unmarshal(message.Params, &attached) == nil {
			s.attached(attached)
		}
	case "Target.detachedFromTarget":
		var detached struct {
			Session string `json:"sessionId"`
		}
		if json.Unmarshal(message.Params, &detached) == nil && detached.Session != "" {
			s.detached(detached.Session)
		}
	case "Fetch.requestPaused":
		var request requestPaused
		if json.Unmarshal(message.Params, &request) == nil && request.ID != "" && message.Session != "" {
			s.pipe.notify(s.ctx, message.Session, "Fetch.continueRequest", request)
		}
	case "Fetch.authRequired":
		var request requestAuth
		if json.Unmarshal(message.Params, &request) == nil && request.ID != "" && message.Session != "" {
			s.pipe.notify(s.ctx, message.Session, "Fetch.continueWithAuth", struct {
				ID   string    `json:"requestId"`
				Auth authReply `json:"authChallengeResponse"`
			}{request.ID, s.authFor(message.Session, request)})
		}
	}
}

func (s *chromeSession) attached(attached targetAttached) {
	id := attached.TargetInfo.ID
	if attached.Session == "" || id == "" {
		return
	}
	s.mu.Lock()
	target := s.targets[id]
	if target == nil {
		target = &chromeTarget{ready: make(chan struct{})}
		s.targets[id] = target
	}
	if target.session != "" {
		s.mu.Unlock()
		return
	}
	target.session = attached.Session
	s.mu.Unlock()
	go s.prepare(target, attached)
}

func (s *chromeSession) prepare(target *chromeTarget, attached targetAttached) {
	defer close(target.ready)
	ctx, cancel := context.WithTimeout(s.ctx, chromeCommandTimeout)
	defer cancel()
	target.err = s.enableFetch(ctx, attached.Session)
	if target.err == nil && (attached.TargetInfo.Type == "page" || attached.TargetInfo.Type == "iframe") {
		target.err = s.pipe.call(ctx, attached.Session, "Target.setAutoAttach", autoAttach("iframe"), nil)
	}
	if attached.Waiting {
		err := s.pipe.call(ctx, attached.Session, "Runtime.runIfWaitingForDebugger", nil, nil)
		if target.err == nil {
			target.err = err
		}
	}
}

func (s *chromeSession) enableFetch(ctx context.Context, session string) error {
	patterns := make([]map[string]string, 0, len(s.routes))
	for _, route := range s.routes {
		patterns = append(patterns, map[string]string{"urlPattern": route + "/*"})
	}
	params := map[string]any{"patterns": patterns, "handleAuthRequests": true}
	return s.pipe.call(ctx, session, "Fetch.enable", params, nil)
}

func (s *chromeSession) detached(session string) {
	s.mu.Lock()
	for id, target := range s.targets {
		if target.session == session {
			delete(s.targets, id)
			break
		}
	}
	s.mu.Unlock()
	for key := range s.attempted {
		if strings.HasPrefix(key, session+"\x00") {
			delete(s.attempted, key)
		}
	}
}

func (s *chromeSession) authFor(session string, request requestAuth) authReply {
	if request.Challenge.Source != "Proxy" {
		return authReply{Action: "Default"}
	}
	key := session + "\x00" + request.ID
	_, repeated := s.attempted[key]
	_, allowed := s.routes.target(request.Request.URL)
	if repeated || allowed != nil || len(s.attempted) >= chromeAuthLimit ||
		request.Challenge.Realm != proxyRealm ||
		!strings.EqualFold(request.Challenge.Scheme, "basic") ||
		!proxyOrigin(request.Challenge.Origin, s.address) {
		return authReply{Action: "CancelAuth"}
	}
	s.attempted[key] = struct{}{}
	return authReply{Action: "ProvideCredentials", Username: "subspace", Password: s.secret}
}

func proxyOrigin(origin, address string) bool {
	u, err := url.Parse(origin)
	return err == nil && u.Scheme == "http" && u.Host == address && u.User == nil &&
		u.RawQuery == "" && u.Fragment == "" && (u.Path == "" || u.Path == "/")
}
