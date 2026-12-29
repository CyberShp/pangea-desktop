// The stable launcher is outside the job owned by a version's PANGEA.exe.
// It is the sole writer of current.json. Setup supplies both paths for the first installation.
package main

import (
	"archive/zip"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

var setupVersion, payloadHash, trustedKey string
var invalid = errors.New("invalid installation or update")
var inUse = errors.New("workbench in use")
var versionFormat = regexp.MustCompile(`^(0|[1-9][0-9]{0,4})[.](0|[1-9][0-9]{0,4})[.](0|[1-9][0-9]{0,4})$`)
var suffix = regexp.MustCompile(`^[0-9a-f]{12}$`)

func validVersion(s string) bool {
	if !versionFormat.MatchString(s) {
		return false
	}
	for _, field := range strings.Split(s, ".") {
		if _, err := strconv.ParseUint(field, 10, 16); err != nil {
			return false
		}
	}
	return true
}

func newer(a, b string) bool {
	if !validVersion(a) || !validVersion(b) {
		return false
	}
	x, y := strings.Split(a, "."), strings.Split(b, ".")
	for i, s := range x {
		l, _ := strconv.Atoi(s)
		r, _ := strconv.Atoi(y[i])
		if l != r {
			return l > r
		}
	}
	return false
}

func version(id string) string {
	v, key, _ := strings.Cut(id, "-")
	if validVersion(v) && suffix.MatchString(key) {
		return v
	}
	return ""
}

type state struct {
	Active   string `json:"active"`
	Previous string `json:"previous"`
	Pending  string `json:"pending"`
	Trying   bool   `json:"trying"`
}

func (s state) valid() bool {
	if s.Active == "" && s.Pending == "" || s.Trying && s.Pending == "" {
		return false
	}
	seen := map[string]bool{}
	for _, id := range []string{s.Active, s.Previous, s.Pending} {
		if id == "" {
			continue
		}
		if version(id) == "" || seen[id] {
			return false
		}
		seen[id] = true
	}
	return s.Pending == "" || !newer(version(s.Active), version(s.Pending))
}

func (s state) promoted() state {
	return state{Active: s.Pending, Previous: s.Active}
}

func (s state) reverted() state {
	return state{Active: s.Active, Previous: s.Previous}
}

func nonce() string { var buf [6]byte; rand.Read(buf[:]); return hex.EncodeToString(buf[:]) }
func direct(path string) bool {
	info, e := os.Lstat(path)
	if e != nil || !info.IsDir() {
		return false
	}
	p, e := filepath.EvalSymlinks(path)
	return e == nil && strings.EqualFold(p, filepath.Clean(path))
}

func ensureDir(path string) error {
	if err := os.Mkdir(path, 0700); err != nil && !os.IsExist(err) {
		return err
	}
	if !direct(path) {
		return invalid
	}
	return nil
}

func small(path string) ([]byte, error) {
	st, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() || st.Size() < 1 || st.Size() > 65536 {
		return nil, invalid
	}
	f, e := os.Open(path)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	bytes, e := io.ReadAll(io.LimitReader(f, 65537))
	if e != nil || int64(len(bytes)) != st.Size() {
		return nil, invalid
	}
	return bytes, nil
}

func atomicWrite(path string, in io.Reader) error {
	tmp, e := os.CreateTemp(filepath.Dir(path), ".install-")
	if e != nil {
		return e
	}
	defer os.Remove(tmp.Name())
	_, e = io.Copy(tmp, in)
	if e == nil {
		e = tmp.Sync()
	}
	closeErr := tmp.Close()
	if e != nil {
		return e
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(tmp.Name(), path)
}

type layout struct{ root, data string }

func (l layout) dir(id string) string { return filepath.Join(l.root, "versions", id) }
func (l layout) save(s state) error {
	if !s.valid() {
		return invalid
	}
	bytes, _ := json.Marshal(installation{s, l.root, l.data})
	if err := atomicWrite(filepath.Join(l.root, "current.json"), strings.NewReader(string(bytes))); err != nil {
		return err
	}
	// Never make an untried update the recovery baseline. A failed second
	// write cannot invalidate a successfully committed launch.
	if s.Active != "" && s.Pending == "" {
		_ = atomicWrite(filepath.Join(l.root, "last-good.json"), strings.NewReader(string(bytes)))
	}
	return nil
}
func (l layout) load() (state, error) {
	bound, s, e := readInstallation(l.root, l)
	if e != nil {
		return state{}, e
	}
	if !bound.same(l) {
		return state{}, invalid
	}
	return s, nil
}

func (l layout) owned(id string) bool {
	if version(id) == "" || !direct(l.dir(id)) {
		return false
	}
	b, err := small(filepath.Join(l.dir(id), ".pangea-version"))
	return err == nil && string(b) == id
}
func (l layout) check(id string) error {
	if !l.owned(id) {
		return invalid
	}
	var m struct{ Profile, Version, Platform string }
	b, err := small(filepath.Join(l.dir(id), "versions.json"))
	if err != nil || json.Unmarshal(b, &m) != nil || m.Profile != "installed" || m.Platform != "win32-x64" || m.Version != version(id) {
		return invalid
	}
	f, e := os.Lstat(filepath.Join(l.dir(id), "PANGEA.exe"))
	if e != nil || !f.Mode().IsRegular() {
		return invalid
	}
	return nil
}

// Only release directories created by this installer are eligible. An open
// external process may keep one alive. Retry on a later clean launch.
func (l layout) prune(keep state) error {
	entries, err := os.ReadDir(filepath.Join(l.root, "versions"))
	if err != nil {
		return err
	}
	var failed error
	for _, entry := range entries {
		id := entry.Name()
		if id == keep.Active || id == keep.Previous || id == keep.Pending || !l.owned(id) {
			continue
		}
		// Keep the ownership marker if a file remains locked.
		files, err := os.ReadDir(l.dir(id))
		if err != nil {
			failed = err
			continue
		}
		complete := true
		for _, file := range files {
			if file.Name() != ".pangea-version" && os.RemoveAll(filepath.Join(l.dir(id), file.Name())) != nil {
				failed = inUse
				complete = false
			}
		}
		if complete {
			if e := os.Remove(filepath.Join(l.dir(id), ".pangea-version")); e != nil {
				failed = e
				continue
			}
			if e := os.Remove(l.dir(id)); e != nil {
				failed = e
			}
		}
	}
	return failed
}

func unpack(file, dest, digest string, report installReporter) error {
	handle, e := os.Open(file)
	if e != nil {
		return e
	}
	defer handle.Close()
	h := sha256.New()
	var sink io.Writer = h
	if report != nil {
		if st, err := handle.Stat(); err == nil && st.Size() > 0 {
			report("verify", 0, st.Size())
			sink = io.MultiWriter(h, &verifiedBytes{total: st.Size(), report: report})
		}
	}
	size, e := io.Copy(sink, handle)
	if e != nil || hex.EncodeToString(h.Sum(nil)) != digest {
		return invalid
	}
	z, e := zip.NewReader(handle, size)
	if e != nil {
		return e
	}
	count := int64(len(z.File))
	if report != nil {
		report("files", 0, count)
	}
	for index, entry := range z.File {
		name, has := strings.CutPrefix(entry.Name, "PANGEA/")
		rel, err := filepath.Localize(name)
		if !has || err != nil || !fs.ValidPath(name) || name == "." || strings.ContainsAny(name, "\\:") || !entry.Mode().IsRegular() {
			return invalid
		}
		out := filepath.Join(dest, rel)
		if e = os.MkdirAll(filepath.Dir(out), 0700); e != nil {
			return e
		}
		f, e := entry.Open()
		if e != nil {
			return e
		}
		dst, e := os.OpenFile(out, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
		if e != nil {
			f.Close()
			return e
		}
		_, e = io.Copy(dst, f)
		f.Close()
		cerr := dst.Close()
		if e != nil {
			return e
		}
		if cerr != nil {
			return cerr
		}
		if report != nil {
			report("files", int64(index+1), count)
		}
	}
	return nil
}

func (l layout) install(exe string) error {
	return l.installWithProgress(exe, nil)
}

func (l layout) installWithProgress(exe string, report installReporter) error {
	if !validVersion(setupVersion) {
		return invalid
	}
	s, e := l.load()
	launcher := filepath.Join(l.root, "PANGEA.exe")
	if os.IsNotExist(e) {
		if _, err := os.Lstat(launcher); !os.IsNotExist(err) {
			return invalid
		}
	} else if e != nil {
		return e
	}
	if newer(version(s.Active), setupVersion) || newer(version(s.Pending), setupVersion) {
		return fmt.Errorf("downgrade refused")
	}
	id := setupVersion + "-" + nonce()
	dest := l.dir(id)
	if e = os.Mkdir(dest, 0700); e != nil {
		return e
	}
	ok := false
	defer func() {
		if !ok {
			os.RemoveAll(dest)
		}
	}()
	if e = os.WriteFile(filepath.Join(dest, ".pangea-version"), []byte(id), 0600); e != nil {
		return e
	}
	if e = unpack(filepath.Join(filepath.Dir(exe), "payload.zip"), dest, payloadHash, report); e != nil {
		return e
	}
	if report != nil {
		report("apply", 0, 0)
	}
	if e = l.check(id); e != nil {
		return e
	}
	source, e := os.Open(exe)
	if e != nil {
		return e
	}
	defer source.Close()
	// On first install, persist ownership before exposing an entry point.
	// If power is lost here a subsequent Setup can repair the installation.
	first := s.Active == "" && s.Pending == ""
	s.Pending = id
	s.Trying = false
	if first {
		if e = l.save(s); e != nil {
			return e
		}
		ok = true
	}
	if e = atomicWrite(launcher, source); e != nil {
		return e
	}
	if !first {
		if e = l.save(s); e != nil {
			return e
		}
		ok = true
	}
	// After repairing a pre-backup installation, none of the old versions
	// has a proven launch. Keep them until the new one passes its first boot.
	if s.Active != "" {
		l.prune(s)
	}
	return nil
}

func (l layout) remove() error {
	if _, e := l.load(); e != nil {
		return e
	}
	if e := os.Remove(filepath.Join(l.root, "PANGEA.exe")); e != nil && !os.IsNotExist(e) {
		return e
	}
	if err := l.prune(state{}); err != nil {
		return err
	}
	if err := os.Remove(filepath.Join(l.root, "last-good.json")); err != nil && !os.IsNotExist(err) {
		return err
	}
	if err := os.Remove(filepath.Join(l.root, "current.json")); err != nil {
		return err
	}
	os.Remove(filepath.Join(l.root, "versions"))
	return nil
}
