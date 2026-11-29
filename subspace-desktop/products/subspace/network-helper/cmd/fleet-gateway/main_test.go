package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

func TestStargateReadOnlyAndServerCredential(t *testing.T) {
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Authorization") != "Bearer synthetic-fleet-secret" {
			t.Error("gateway did not use the fleet credential")
		}
		if r.Header.Get("Cookie") != "" {
			t.Error("client cookie reached the service")
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	file := filepath.Join(t.TempDir(), "bearer")
	if err := os.WriteFile(file, []byte("synthetic-fleet-secret\n"), 0600); err != nil {
		t.Fatal(err)
	}
	handler, err := (service{Kind: "stargate", Upstream: upstream.URL, BearerFile: file}).handler()
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		method, path string
		code         int
	}{
		{http.MethodGet, "/api/v1/fleet", http.StatusNoContent},
		{http.MethodPost, "/api/v1/fleet", http.StatusNotFound},
		{http.MethodGet, "/internal/config", http.StatusNotFound},
	} {
		request := httptest.NewRequest(test.method, test.path, nil)
		request.Header.Set("Authorization", "Bearer client-token")
		request.Header.Set("Cookie", "client-cookie=1")
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, request)
		if result.Code != test.code {
			t.Errorf("%s %s gave %d, wanted %d", test.method, test.path, result.Code, test.code)
		}
	}
	if total := calls.Load(); total != 1 {
		t.Errorf("forwarded %d requests, wanted one", total)
	}
}

func TestThePrivateApiPreservesDeviceAuthAndRefusesDevelopmentSignin(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer device-signature" {
			t.Error("device authorization did not reach the API")
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	handler, err := (service{Kind: "subspace-api", Upstream: upstream.URL}).handler()
	if err != nil {
		t.Fatal(err)
	}
	for path, status := range map[string]int{
		"/api/v1/me":                        http.StatusNoContent,
		"/api/v1/pairing/redeem":            http.StatusNoContent,
		"/api/v1/auth/dev/token":            http.StatusNotFound,
		"/api/v1/auth/other/../dev/%74oken": http.StatusNotFound,
	} {
		request := httptest.NewRequest(http.MethodPost, path, nil)
		request.Header.Set("Authorization", "Bearer device-signature")
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, request)
		if result.Code != status {
			t.Errorf("%s gave %d, wanted %d", path, result.Code, status)
		}
	}
}
