package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testKey(t *testing.T) (string, ed25519.PrivateKey) {
	t.Helper()
	public, private, e := ed25519.GenerateKey(rand.Reader)
	must(t, e)
	der, e := x509.MarshalPKIXPublicKey(public)
	must(t, e)
	key := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
	return base64.StdEncoding.EncodeToString(key), private
}

func TestVerifiedSetup(t *testing.T) {
	l := fixture(t)
	const current, next = "5.0.9", "5.0.10"
	const contents = "test setup"
	key, private := testKey(t)
	wrong, _ := testKey(t)
	root := updateDir(l.data)
	dir := filepath.Join(root, next)
	setup := filepath.Join(dir, "PANGEA-Desktop-Setup-5.0.10-x64.exe")
	manifest := filepath.Join(dir, "release.json")
	signature := manifest + ".sig"
	pending := filepath.Join(root, "pending.json")
	// Use the same lower-case wire names as the release script, independently
	// of the Go decoder. Sign even the invalid claims to test policy separately.
	prepare := func(field string, value any) {
		t.Helper()
		trustedKey = key
		pkg := map[string]any{"name": filepath.Base(setup), "size": len(contents), "sha256": checksum([]byte(contents))}
		doc := map[string]any{
			"schema_version": 1, "product": "PANGEA Desktop", "channel": "stable", "profile": "installed",
			"version": next, "platform": "win32", "arch": "x64", "package": pkg,
		}
		if name, ok := strings.CutPrefix(field, "package."); ok {
			pkg[name] = value
		} else if field != "" {
			doc[field] = value
		}
		bytes, e := json.MarshalIndent(doc, "", "  ")
		must(t, e)
		bytes = append(bytes, '\n')
		put(t, manifest, string(bytes))
		put(t, signature, base64.StdEncoding.EncodeToString(ed25519.Sign(private, bytes))+"\n")
		put(t, pending, "{\"version\":\"5.0.10\"}")
		put(t, setup, contents)
	}
	reject := func(t *testing.T, version string) {
		t.Helper()
		if path, e := verifiedSetup(l.data, version); e == nil || path != "" {
			t.Fatalf("unexpected approval: %q %v", path, e)
		}
	}
	prepare("", nil)
	got, e := verifiedSetup(l.data, current)
	must(t, e)
	if got != setup {
		t.Fatalf("unexpected Setup path: %s", got)
	}
	reject(t, next)
	reject(t, "6.0.0")
	for field, value := range map[string]any{
		"schema_version": 2, "product": "Other", "channel": "beta", "profile": "fresh", "platform": "darwin",
		"arch": "arm64", "version": "5.0.11", "package.name": "other.exe", "package.size": 1 << 31,
		"package.sha256": checksum([]byte("wrong")),
	} {
		t.Run(field, func(t *testing.T) { prepare(field, value); reject(t, current) })
	}
	for name, change := range map[string]func(){
		"other-key":         func() { trustedKey = wrong },
		"missing-key":       func() { trustedKey = "" },
		"wrong-signature":   func() { put(t, signature, base64.StdEncoding.EncodeToString(make([]byte, ed25519.SignatureSize))) },
		"broken-signature":  func() { put(t, signature, "not base64!") },
		"removed-signature": func() { must(t, os.Remove(signature)) },
		"edited-manifest":   func() { b, e := os.ReadFile(manifest); must(t, e); put(t, manifest, string(b)+" ") },
		"altered-same-size": func() { put(t, setup, "Test setup") },
		"truncated":         func() { put(t, setup, "test") },
		"no-installer":      func() { must(t, os.Remove(setup)) },
		"other-version":     func() { put(t, pending, "{\"version\":\"5.0.11\"}") },
		"oversized-receipt": func() { put(t, pending, strings.Repeat(" ", 65536)+"{\"version\":\"5.0.10\"}") },
	} {
		t.Run(name, func(t *testing.T) { prepare("", nil); change(); reject(t, current) })
	}
	prepare("", nil)
	put(t, filepath.Join(dir, "note.md"), "unrelated")
	put(t, filepath.Join(root, "source.json"), "source")
	releaseCache(l.data, next)
	for _, path := range []string{setup, manifest, signature} {
		missing(t, path)
	}
	expectFile(t, filepath.Join(root, "source.json"), "source")
	expectFile(t, filepath.Join(dir, "note.md"), "unrelated")
}
