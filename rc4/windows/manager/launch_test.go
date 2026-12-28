package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// A copy of the test binary stands in for a version's app. Exercise real
// process exit codes and one-time readiness files without invoking Electron.
func TestMain(m *testing.M) {
	if proof := os.Getenv("PANGEA_TEST_PROOF"); proof != "" && filepath.Base(os.Args[0]) == "PANGEA.exe" {
		token := os.Getenv("PANGEA_BOOT_TOKEN")
		if token == "" || len(os.Args) != 2 || os.Getenv("PANGEA_INSTALLED_DATA") != os.Getenv("PANGEA_TEST_DATA") {
			os.Exit(99)
		}
		if proof != "absent" {
			value := token
			if proof == "wrong" {
				value = "stale receipt"
			}
			if e := os.WriteFile(filepath.Join(os.Getenv("PANGEA_TEST_DATA"), ".ready-"+token), []byte(value), 0600); e != nil {
				os.Exit(98)
			}
		}
		if proof == "update" {
			os.Exit(approvedUpdate)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestRunVersionChecksReceiptEvenOnFastExit(t *testing.T) {
	l := fixture(t)
	s := stage(t, l, "5.0.0")
	executable, e := os.Executable()
	must(t, e)
	binary, e := os.ReadFile(executable)
	must(t, e)
	path := filepath.Join(l.dir(s.Pending), "PANGEA.exe")
	must(t, os.Remove(path))
	must(t, os.WriteFile(path, binary, 0700))
	t.Setenv("PANGEA_TEST_DATA", l.data)
	t.Setenv("PANGEA_INSTALLED_DATA", "wrong-inherited-value")
	for _, test := range []struct {
		proof, mode string
		calls, code int
		fail        bool
	}{
		{"absent", "--open", 0, 1, true},
		{"wrong", "--open", 0, 1, true},
		{"valid", "--open", 1, 0, false},
		{"update", "--open", 1, approvedUpdate, false},
		{"update", "--verify", 1, 1, true},
		{"save-error", "--open", 1, 1, true},
	} {
		t.Run(test.proof+test.mode, func(t *testing.T) {
			t.Setenv("PANGEA_TEST_PROOF", test.proof)
			calls := 0
			persistErr := errors.New("cannot persist confirmation")
			code, e := l.runVersion(s.Pending, test.mode, func() error {
				calls++
				if test.proof == "save-error" {
					return persistErr
				}
				return nil
			})
			if calls != test.calls || code != test.code || (e != nil) != test.fail {
				t.Fatalf("ready=%d code=%d err=%v", calls, code, e)
			}
			if test.proof == "save-error" && !errors.Is(e, persistErr) {
				t.Fatalf("lost callback error: %v", e)
			}
			items, e := os.ReadDir(l.data)
			must(t, e)
			if len(items) != 0 {
				t.Fatalf("orphaned receipt: %v", items)
			}
		})
	}
}
