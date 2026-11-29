package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

const (
	browserFixtureProxy = "127.0.0.1:9876"
	browserFixtureHost  = "preview.example.invalid"
	browserFixtureURL   = "https://" + browserFixtureHost + "/artifact?file=result"
)

func TestPrivateChromeRoutesAndArguments(t *testing.T) {
	password := strings.Repeat("a", 64)
	b, err := newPrivateBrowser(t.Context(), browserFixtureProxy, password, []string{
		browserFixtureHost + ":443", "tools.example.invalid:8443",
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, raw := range []string{browserFixtureURL, "https://tools.example.invalid:8443/"} {
		if got, err := b.routes.target(raw); err != nil || got != raw {
			t.Fatalf("valid URL refused: %q, %v", got, err)
		}
	}
	for _, raw := range []string{
		"http://" + browserFixtureHost + "/",
		"https://" + browserFixtureHost + ":8443/",
		"https://" + browserFixtureHost + ".example.invalid/",
		"https://user@" + browserFixtureHost + "/",
		"https://tools.example.invalid/",
	} {
		if _, err := b.routes.target(raw); err == nil {
			t.Fatalf("unexpected private URL %q", raw)
		}
	}
	if _, err := newBrowserRoutes([]string{"localhost:443"}); err == nil {
		t.Fatal("Chrome's loopback PAC bypass makes this an unsafe private origin")
	}
	checkChromeArgs(t, chromeArgs(t.TempDir(), b.routes, b.address), password)
}

func checkChromeArgs(t *testing.T, arguments []string, password string) {
	t.Helper()
	pacPrefix := "--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,"
	pac := ""
	hasPipe := false
	for _, arg := range arguments {
		if strings.Contains(arg, password) || strings.Contains(arg, "remote-debugging-port") ||
			strings.Contains(arg, "ignore-certificate-errors") || strings.Contains(arg, "no-sandbox") {
			t.Fatal("Chrome flags weaken transport isolation")
		}
		hasPipe = hasPipe || arg == "--remote-debugging-pipe"
		if encoded, ok := strings.CutPrefix(arg, pacPrefix); ok {
			body, err := base64.StdEncoding.DecodeString(encoded)
			if err != nil {
				t.Fatal(err)
			}
			pac = string(body)
		}
	}
	if !hasPipe || !strings.Contains(pac, `["https://preview.example.invalid/","https://tools.example.invalid:8443/"]`) ||
		!strings.Contains(pac, `? "PROXY 127.0.0.1:9876" : 'DIRECT'`) || strings.Contains(pac, password) {
		t.Fatal("Chrome PAC does not scope traffic to the exact private origins")
	}
}

func TestChromeAuthOnlyForExactProxyAndPrivateDestination(t *testing.T) {
	s, password := fixtureSession(t.Context(), t, nil)
	challenge := fixtureAuth(t, browserFixtureURL, "Proxy", "http://"+browserFixtureProxy+"/", proxyRealm, "1")
	want := authReply{Action: "ProvideCredentials", Username: "subspace", Password: password}
	if got := s.authFor("page", challenge); got != want {
		t.Fatal("the configured proxy challenge did not receive the ephemeral proxy credential")
	}
	if got := s.authFor("page", challenge); got != (authReply{Action: "CancelAuth"}) {
		t.Fatal("a repeated challenge should not retry the same credential")
	}
	for _, tc := range []struct{ url, source, origin, realm, action string }{
		{browserFixtureURL, "Server", "http://" + browserFixtureProxy, proxyRealm, "Default"},
		{browserFixtureURL, "", "http://" + browserFixtureProxy, proxyRealm, "Default"},
		{browserFixtureURL, "Proxy", "http://127.0.0.1:1234", proxyRealm, "CancelAuth"},
		{browserFixtureURL, "Proxy", "http://" + browserFixtureProxy, "Unrelated", "CancelAuth"},
		{"https://outside.example.invalid/", "Proxy", "http://" + browserFixtureProxy, proxyRealm, "CancelAuth"},
	} {
		challenge := fixtureAuth(t, tc.url, tc.source, tc.origin, tc.realm, "2")
		if got := s.authFor("page", challenge); got != (authReply{Action: tc.action}) {
			t.Fatal("unauthorised challenge received an incorrect response")
		}
	}
}

func TestChromePipeAttachesAndAuthenticatesBeforeNavigationCompletes(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	cdp, fake := fakeChrome(t, ctx)
	s, password := fixtureSession(ctx, t, cdp)
	go cdp.listen(s.event)
	watch := make(chan error, 1)
	go func() { watch <- s.watch(ctx) }()
	watching := fake.read(t, "", "Target.setAutoAttach")
	fake.write(t, reply(watching, map[string]string{}))
	if err := <-watch; err != nil {
		t.Fatal(err)
	}

	opened := make(chan error, 1)
	go func() { opened <- s.open(ctx, browserFixtureURL) }()
	create := fake.read(t, "", "Target.createTarget")
	wantBlank := map[string]any{"url": "about:blank"}
	if !reflect.DeepEqual(create.Params, wantBlank) {
		t.Fatal("attempted to navigate before proxy authentication was installed")
	}
	// Chrome can report the new session before replying to createTarget.
	fake.write(t, map[string]any{"method": "Target.attachedToTarget", "params": map[string]any{
		"sessionId": "page", "waitingForDebugger": true,
		"targetInfo": map[string]string{"targetId": "tab", "type": "page"},
	}})
	fake.write(t, reply(create, map[string]string{"targetId": "tab"}))
	fetch := fake.read(t, "page", "Fetch.enable")
	fake.write(t, reply(fetch, map[string]string{}))
	iframes := fake.read(t, "page", "Target.setAutoAttach")
	fake.write(t, reply(iframes, map[string]string{}))
	resume := fake.read(t, "page", "Runtime.runIfWaitingForDebugger")
	fake.write(t, reply(resume, map[string]string{}))
	page := fake.read(t, "page", "Page.enable")
	fake.write(t, reply(page, map[string]string{}))
	lifecycle := fake.read(t, "page", "Page.setLifecycleEventsEnabled")
	fake.write(t, reply(lifecycle, map[string]string{}))
	activate := fake.read(t, "", "Target.activateTarget")
	if !reflect.DeepEqual(activate.Params, map[string]any{"targetId": "tab"}) {
		t.Fatal("Chrome did not activate the new private tab")
	}
	fake.write(t, reply(activate, map[string]string{}))
	navigate := fake.read(t, "page", "Page.navigate")
	if !reflect.DeepEqual(navigate.Params, map[string]any{"url": browserFixtureURL}) {
		t.Fatal("Chrome did not receive the original HTTPS URL")
	}

	fake.write(t, event("page", "Fetch.requestPaused", requestPaused{ID: "load"}))
	proceed := fake.read(t, "page", "Fetch.continueRequest")
	fake.write(t, reply(proceed, map[string]string{}))
	auth := fixtureAuth(t, browserFixtureURL, "Proxy", "http://"+browserFixtureProxy, proxyRealm, "load")
	fake.write(t, event("page", "Fetch.authRequired", auth))
	authCommand := fake.read(t, "page", "Fetch.continueWithAuth")
	wantAuth := map[string]any{"requestId": "load", "authChallengeResponse": map[string]any{
		"response": "ProvideCredentials", "username": "subspace", "password": password,
	}}
	if !reflect.DeepEqual(authCommand.Params, wantAuth) {
		t.Fatal("the configured proxy credential was not offered through the DevTools pipe")
	}
	fake.write(t, reply(authCommand, map[string]string{}))
	fake.write(t, pageLoaded("frame", "initial-blank"))
	fake.write(t, pageLoaded("child-frame", "private-loader"))
	fake.write(t, reply(navigate, map[string]string{"frameId": "frame", "loaderId": "private-loader"}))
	select {
	case err := <-opened:
		t.Fatalf("Chrome reported an unrelated load as complete: %v", err)
	case <-time.After(25 * time.Millisecond):
	}
	fake.write(t, pageLoaded("frame", "private-loader"))
	if err := <-opened; err != nil {
		t.Fatal(err)
	}
}

func pageLoaded(frame, loader string) map[string]any {
	return event("page", "Page.lifecycleEvent", map[string]string{"name": "load", "frameId": frame, "loaderId": loader})
}

func fixtureSession(ctx context.Context, t *testing.T, cdp *chromePipe) (*chromeSession, string) {
	t.Helper()
	password := strings.Repeat("a", 64)
	routes, err := newBrowserRoutes([]string{browserFixtureHost + ":443"})
	if err != nil {
		t.Fatal(err)
	}
	return newChromeSession(ctx, cdp, browserFixtureProxy, password, routes), password
}

func fixtureAuth(t *testing.T, requestURL, source, origin, realm, id string) requestAuth {
	t.Helper()
	data, err := json.Marshal(map[string]any{
		"requestId": id, "request": map[string]string{"url": requestURL},
		"authChallenge": map[string]string{"source": source, "origin": origin, "realm": realm, "scheme": "basic"},
	})
	if err != nil {
		t.Fatal(err)
	}
	var challenge requestAuth
	if err := json.Unmarshal(data, &challenge); err != nil {
		t.Fatal(err)
	}
	return challenge
}

type chromeFixture struct {
	in  *bufio.Reader
	out *os.File
}

func fakeChrome(t *testing.T, ctx context.Context) (*chromePipe, chromeFixture) {
	t.Helper()
	browserRead, parentWrite, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = browserRead.Close() })
	parentRead, browserWrite, err := os.Pipe()
	if err != nil {
		_ = parentWrite.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = browserWrite.Close() })
	end, _ := ctx.Deadline()
	_ = browserRead.SetReadDeadline(end)
	_ = browserWrite.SetWriteDeadline(end)
	pipe := newChromePipe(parentRead, parentWrite)
	t.Cleanup(pipe.close)
	return pipe, chromeFixture{in: bufio.NewReader(browserRead), out: browserWrite}
}

func (f chromeFixture) read(t *testing.T, session, method string) chromeCommand {
	t.Helper()
	frame, err := f.in.ReadBytes(0)
	if err != nil {
		t.Fatal(err)
	}
	var command chromeCommand
	if json.Unmarshal(frame[:len(frame)-1], &command) != nil || command.Session != session || command.Method != method {
		t.Fatalf("expected %s on session %q, got %s on %q", method, session, command.Method, command.Session)
	}
	return command
}

func (f chromeFixture) write(t *testing.T, payload any) {
	t.Helper()
	frame, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.out.Write(append(frame, 0)); err != nil {
		t.Fatal(err)
	}
}

func reply(command chromeCommand, result any) map[string]any {
	return map[string]any{"id": command.ID, "result": result}
}

func event(session, name string, params any) map[string]any {
	return map[string]any{"sessionId": session, "method": name, "params": params}
}
