package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func must(t *testing.T, e error) {
	t.Helper()
	if e != nil {
		t.Fatal(e)
	}
}

func put(t *testing.T, path, content string) {
	t.Helper()
	must(t, os.MkdirAll(filepath.Dir(path), 0700))
	must(t, os.WriteFile(path, []byte(content), 0600))
}

func expectFile(t *testing.T, path, content string) {
	t.Helper()
	b, err := os.ReadFile(path)
	must(t, err)
	if string(b) != content {
		t.Fatalf("changed file %s", path)
	}
}

func missing(t *testing.T, path string) {
	t.Helper()
	if _, e := os.Lstat(path); !os.IsNotExist(e) {
		t.Fatalf("expected %s to be absent, got %v", path, e)
	}
}

// Match the manager's physical path checks, including macOS /var -> /private/var.
// Each test owns its fake release, installation, and user data.
func fixture(t *testing.T) layout {
	t.Helper()
	root, e := filepath.EvalSymlinks(t.TempDir())
	must(t, e)
	l := layout{root: filepath.Join(root, "Programs", "PANGEA"), data: filepath.Join(root, "PANGEA-Data")}
	must(t, os.MkdirAll(l.dir(""), 0700))
	must(t, os.MkdirAll(l.data, 0700))
	v, h, k := setupVersion, payloadHash, trustedKey
	t.Cleanup(func() { setupVersion, payloadHash, trustedKey = v, h, k })
	return l
}

func checksum(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }

// Build actual, tiny payload archives and use the production extractor.
func payload(t *testing.T, v string, extra ...string) string {
	t.Helper()
	var buf bytes.Buffer
	z := zip.NewWriter(&buf)
	add := func(name, content string) {
		w, e := z.Create(name)
		must(t, e)
		_, e = w.Write([]byte(content))
		must(t, e)
	}
	add("PANGEA/PANGEA.exe", "app "+v)
	add("PANGEA/versions.json", fmt.Sprintf("{\"profile\":\"installed\",\"platform\":\"win32-x64\",\"version\":%q}", v))
	add("PANGEA/rc4/node/bin/node.exe", "runtime")
	for _, name := range extra {
		add(name, "extra")
	}
	must(t, z.Close())
	setupVersion, payloadHash = v, checksum(buf.Bytes())
	dir := t.TempDir()
	path := filepath.Join(dir, "manager.exe")
	put(t, path, "manager "+v)
	put(t, filepath.Join(dir, "payload.zip"), buf.String())
	return path
}

func loadState(t *testing.T, l layout) state {
	t.Helper()
	s, e := l.load()
	must(t, e)
	return s
}

func expectState(t *testing.T, l layout, want state) {
	t.Helper()
	if got := loadState(t, l); got != want {
		t.Fatalf("current.json = %+v, want %+v", got, want)
	}
}

func stage(t *testing.T, l layout, v string) state {
	t.Helper()
	must(t, l.install(payload(t, v)))
	s := loadState(t, l)
	if version(s.Pending) != v || s.Trying {
		t.Fatalf("unexpected stage %+v", s)
	}
	must(t, l.check(s.Pending))
	expectFile(t, filepath.Join(l.root, "PANGEA.exe"), "manager "+v)
	expectFile(t, filepath.Join(l.dir(s.Pending), "rc4", "node", "bin", "node.exe"), "runtime")
	return s
}

func neverRollback(t *testing.T) func(string) {
	return func(v string) { t.Fatalf("unexpected rollback to %s", v) }
}

func promote(t *testing.T, l layout, s state) state {
	t.Helper()
	expected := state{Active: s.Pending, Previous: s.Active}
	code, e := l.launch(s, "--open", func(id, mode string, ready func() error) (int, error) {
		if id != s.Pending || mode != "--open" || ready == nil {
			t.Fatalf("wrong trial %s %s", id, mode)
		}
		s.Trying = true
		expectState(t, l, s)
		must(t, ready())
		expectState(t, l, expected)
		return 0, nil
	}, neverRollback(t))
	must(t, e)
	if code != 0 {
		t.Fatalf("exit %d", code)
	}
	expectState(t, l, expected)
	return expected
}

func TestFreshHeldUntilReady(t *testing.T) {
	l := fixture(t)
	s := stage(t, l, "5.0.0")
	if s.Active != "" || s.Previous != "" {
		t.Fatalf("premature activation: %+v", s)
	}
	checks := 0
	_, e := l.launch(s, "--check", func(id, mode string, ready func() error) (int, error) {
		checks++
		if mode != "--check" || id != s.Pending || ready != nil {
			t.Fatal("check must not confirm")
		}
		return 0, nil
	}, neverRollback(t))
	must(t, e)
	if checks != 1 {
		t.Fatal("check did not run")
	}
	expectState(t, l, s)
	// A fresh installation has no fall-back. A failed first boot is retryable.
	fail := errors.New("host not ready")
	code, e := l.launch(s, "--open", func(string, string, func() error) (int, error) { return 1, fail }, neverRollback(t))
	if code == 0 || !errors.Is(e, fail) {
		t.Fatalf("first boot: %d %v", code, e)
	}
	s.Trying = true
	expectState(t, l, s)
	promote(t, l, loadState(t, l))
}

func TestUpgradeRepairAndDowngrade(t *testing.T) {
	l := fixture(t)
	a := promote(t, l, stage(t, l, "5.0.9"))
	b := stage(t, l, "5.0.10")
	if b.Active != a.Active {
		t.Fatal("install displaced live app")
	}
	reject := func(v string, s state) {
		t.Helper()
		if l.install(payload(t, v)) == nil {
			t.Fatal("downgrade accepted")
		}
		expectState(t, l, s)
		expectFile(t, filepath.Join(l.root, "PANGEA.exe"), "manager 5.0.10")
	}
	reject("5.0.9", b)
	active := promote(t, l, b)
	reject("4.99.99", active)
	must(t, os.Remove(filepath.Join(l.dir(active.Active), "PANGEA.exe")))
	repair := stage(t, l, "5.0.10")
	if repair.Pending == active.Active || repair.Active != active.Active {
		t.Fatalf("repair must stage separately: %+v", repair)
	}
	repaired := promote(t, l, repair)
	must(t, l.check(repaired.Active))
}

func TestCandidateFailureOrInterruptedTrial(t *testing.T) {
	for _, cutOff := range []bool{false, true} {
		t.Run(fmt.Sprintf("interrupted=%t", cutOff), func(t *testing.T) {
			l := fixture(t)
			promote(t, l, stage(t, l, "5.0.0"))
			good := promote(t, l, stage(t, l, "5.0.1"))
			s := stage(t, l, "5.3.0")
			if cutOff {
				// The launcher was terminated after it persisted the trial flag.
				s.Trying = true
				must(t, l.save(s))
			}
			candidate, restored, notice := 0, 0, 0
			code, e := l.launch(loadState(t, l), "--open", func(id, mode string, ready func() error) (int, error) {
				switch id {
				case s.Pending:
					candidate++
					if ready == nil || !loadState(t, l).Trying {
						t.Fatal("trial unprotected")
					}
					return 1, invalid
				case good.Active:
					restored++
					expectState(t, l, good)
					if ready != nil {
						t.Fatal("fallback must not be another trial")
					}
					return 0, nil
				}
				t.Fatalf("unexpected executable %s", id)
				return 1, invalid
			}, func(v string) {
				notice++
				if v != "5.0.1" {
					t.Errorf("wrong display version %s", v)
				}
			})
			must(t, e)
			if code != 0 || restored != 1 || notice != 1 || (cutOff && candidate != 0) || (!cutOff && candidate != 1) {
				t.Fatalf("code=%d candidate=%d restored=%d notice=%d", code, candidate, restored, notice)
			}
			expectState(t, l, good)
			must(t, l.check(good.Previous))
			missing(t, l.dir(s.Pending))
		})
	}
}

func TestPostReadyFailureKeepsPromotedVersion(t *testing.T) {
	l := fixture(t)
	promote(t, l, stage(t, l, "5.1.0"))
	s := stage(t, l, "6.0.0")
	late := errors.New("error after workbench opened")
	code, e := l.launch(s, "--open", func(id, mode string, ready func() error) (int, error) {
		must(t, ready())
		return 1, late
	}, neverRollback(t))
	if code == 0 || !errors.Is(e, late) {
		t.Fatalf("late error lost: %d %v", code, e)
	}
	expectState(t, l, state{Active: s.Pending, Previous: s.Active})
}

func TestPruneAndRemoveStayWithinOwnedVersions(t *testing.T) {
	l := fixture(t)
	sentinel := []string{
		filepath.Join(l.data, "instances", "workbench", "work", "pangea-data", "runs", "test", "report.md"),
		filepath.Join(l.data, "instances", "workbench", "dsh", "skills", "local", "SKILL.md"),
		filepath.Join(l.root, "notes.txt"),
		filepath.Join(l.dir("9.0.0-000000000000"), "keep"),
		filepath.Join(l.dir("other"), "keep"),
	}
	for _, path := range sentinel {
		put(t, path, "private")
	}
	put(t, filepath.Join(l.dir("9.0.0-000000000000"), ".pangea-version"), "other")
	first := promote(t, l, stage(t, l, "5.0.0"))
	promote(t, l, stage(t, l, "5.0.1"))
	promote(t, l, stage(t, l, "5.0.2"))
	held := stage(t, l, "5.0.3")
	l.prune(held)
	missing(t, l.dir(first.Active))
	kept := []string{held.Active, held.Previous, held.Pending}
	for _, id := range kept {
		must(t, l.check(id))
	}
	must(t, l.remove())
	for _, id := range kept {
		missing(t, l.dir(id))
	}
	missing(t, filepath.Join(l.root, "current.json"))
	missing(t, filepath.Join(l.root, "PANGEA.exe"))
	for _, path := range sentinel {
		expectFile(t, path, "private")
	}
	promote(t, l, stage(t, l, "5.4.0"))
	for _, path := range sentinel {
		expectFile(t, path, "private")
	}
}

func TestBrokenPayloadLeavesActiveInstallationAlone(t *testing.T) {
	l := fixture(t)
	active := promote(t, l, stage(t, l, "5.0.0"))
	for _, entry := range []string{"bad-hash", "bad-version", "PANGEA/../escape", "PANGEA/PANGEA.exe", "PANGEA/.pangea-version", "wrong-root/file", "PANGEA/bad\\name"} {
		path := payload(t, "5.1.0", entry)
		switch entry {
		case "bad-hash":
			path = payload(t, "5.1.0")
			payloadHash = checksum([]byte("other"))
		case "bad-version":
			path = payload(t, "5.1.0")
			setupVersion = "5.2.0"
		}
		if l.install(path) == nil {
			t.Fatalf("installed %q", entry)
		}
		expectState(t, l, active)
		expectFile(t, filepath.Join(l.root, "PANGEA.exe"), "manager 5.0.0")
		items, e := os.ReadDir(l.dir(""))
		must(t, e)
		if len(items) != 1 || items[0].Name() != active.Active {
			t.Fatalf("%q left candidate files behind", entry)
		}
	}
}

func TestInvalidStateIsNotUsedOrOverwritten(t *testing.T) {
	l := fixture(t)
	s := promote(t, l, stage(t, l, "5.2.0"))
	for _, bad := range []state{{}, {Active: s.Active, Trying: true}, {Active: s.Active, Previous: s.Active},
		{Active: "../other"}, {Active: s.Active, Pending: "5.1.0-111111111111"}} {
		if l.save(bad) == nil {
			t.Fatalf("saved invalid state %+v", bad)
		}
		expectState(t, l, s)
	}
	path := filepath.Join(l.root, "current.json")
	put(t, path, "{broken")
	if l.install(payload(t, "5.3.0")) == nil || l.remove() == nil {
		t.Fatal("ignored damaged state")
	}
	expectFile(t, path, "{broken")
	must(t, l.check(s.Active))
}
