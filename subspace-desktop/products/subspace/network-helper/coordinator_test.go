package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestLocalCoordinatorTrust(t *testing.T) {
	coordinator := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		response.WriteHeader(http.StatusNoContent)
	}))
	defer coordinator.Close()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	unrelated := &x509.Certificate{
		SerialNumber: big.NewInt(1), NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour),
	}
	cert, err := x509.CreateCertificate(rand.Reader, unrelated, unrelated, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	for _, check := range []struct {
		name   string
		trust  []byte
		path   string
		status int
	}{
		{"trusted", coordinator.Certificate().Raw, "/key", http.StatusNoContent},
		{"unknown certificate", cert, "/key", http.StatusBadGateway},
		{"no service forwarding", coordinator.Certificate().Raw, "/health", http.StatusNotFound},
	} {
		t.Run(check.name, func(t *testing.T) {
			trust := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: check.trust})
			proxy, err := newCoordinatorProxy(coordinator.URL, string(trust))
			if err != nil {
				t.Fatal(err)
			}
			defer proxy.close()
			response, err := http.Get(proxy.url + check.path)
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			if response.StatusCode != check.status {
				t.Errorf("status = %d, want %d", response.StatusCode, check.status)
			}
		})
	}
}
