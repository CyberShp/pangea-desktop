package main

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"io"
	"os"
	"path/filepath"
	"strings"
)

type release struct {
	Schema                                             int `json:"schema_version"`
	Product, Channel, Profile, Platform, Arch, Version string
	Package                                            struct {
		Name, SHA256 string
		Size         int64
	}
}

func updateDir(data string) string {
	return filepath.Join(data, "instances", "workbench", "updates")
}

func setupName(v string) string { return "PANGEA-Desktop-Setup-" + v + "-x64.exe" }

// Check again in the independent launcher after the app has fully exited.
// Only the compiled-in public key and a canonical, signed filename are trusted.
func verifiedSetup(data, current string) (string, error) {
	root := updateDir(data)
	if !direct(root) {
		return "", invalid
	}
	var pending struct{ Version string }
	b, e := small(filepath.Join(root, "pending.json"))
	if e != nil || json.Unmarshal(b, &pending) != nil || !newer(pending.Version, current) {
		return "", invalid
	}
	dir := filepath.Join(root, pending.Version)
	if !direct(dir) {
		return "", invalid
	}
	manifest, e := small(filepath.Join(dir, "release.json"))
	if e != nil {
		return "", invalid
	}
	sig, e := small(filepath.Join(dir, "release.json.sig"))
	if e != nil {
		return "", invalid
	}
	raw, e := base64.StdEncoding.DecodeString(strings.TrimSpace(string(sig)))
	if e != nil {
		return "", invalid
	}
	keyData, e := base64.StdEncoding.DecodeString(trustedKey)
	if e != nil {
		return "", invalid
	}
	block, _ := pem.Decode(keyData)
	if block == nil {
		return "", invalid
	}
	parsed, e := x509.ParsePKIXPublicKey(block.Bytes)
	if e != nil {
		return "", invalid
	}
	key, ok := parsed.(ed25519.PublicKey)
	if !ok || !ed25519.Verify(key, manifest, raw) {
		return "", invalid
	}
	var doc release
	if json.Unmarshal(manifest, &doc) != nil || doc.Schema != 1 || doc.Product != "PANGEA Desktop" || doc.Profile != "installed" || doc.Channel != "stable" || doc.Platform != "win32" || doc.Arch != "x64" || doc.Version != pending.Version {
		return "", invalid
	}
	pkg := doc.Package
	if pkg.Name != setupName(pending.Version) || pkg.Size <= 0 || pkg.Size >= 1<<31 {
		return "", invalid
	}
	path := filepath.Join(dir, pkg.Name)
	st, e := os.Lstat(path)
	if e != nil || !st.Mode().IsRegular() || st.Size() != pkg.Size {
		return "", invalid
	}
	f, e := os.Open(path)
	if e != nil {
		return "", e
	}
	defer f.Close()
	h := sha256.New()
	if n, e := io.Copy(h, io.LimitReader(f, pkg.Size+1)); e != nil || n != pkg.Size || hex.EncodeToString(h.Sum(nil)) != pkg.SHA256 {
		return "", invalid
	}
	return path, nil
}

func releaseCache(data, v string) {
	if !validVersion(v) {
		return
	}
	dir := filepath.Join(updateDir(data), v)
	if !direct(dir) {
		return
	}
	for _, name := range []string{setupName(v), "release.json", "release.json.sig"} {
		os.Remove(filepath.Join(dir, name))
	}
	os.Remove(dir)
}
