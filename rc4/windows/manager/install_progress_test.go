package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstallReportsOnlyVerifiedBytesAndClosedFiles(t *testing.T) {
	l := fixture(t)
	before := promote(t, l, stage(t, l, "5.0.0"))
	exe := payload(t, "5.0.1", "PANGEA/empty-marker")
	st, err := os.Stat(filepath.Join(filepath.Dir(exe), "payload.zip"))
	must(t, err)
	var hashed, files int64
	var applying bool
	must(t, l.installWithProgress(exe, func(stage string, done, total int64) {
		switch stage {
		case "verify":
			if done < hashed || done > total || total != st.Size() || files != 0 || applying {
				t.Fatalf("verify %d/%d", done, total)
			}
			hashed = done
		case "files":
			if hashed != st.Size() || done != files || total != 4 || applying {
				t.Fatalf("unpack %d/%d before verification or out of order", done, total)
			}
			files++
		case "apply":
			if files != 5 || applying {
				t.Fatal("applied before all four entries closed")
			}
			applying = true
		default:
			t.Fatalf("unknown stage %q", stage)
		}
	}))
	s := loadState(t, l)
	if !applying || s.Active != before.Active || version(s.Pending) != "5.0.1" {
		t.Fatal("display progress must not confirm a pending installation")
	}
}

func TestInvalidPayloadCannotFinishProgress(t *testing.T) {
	l := fixture(t)
	before := promote(t, l, stage(t, l, "5.0.0"))
	for _, corrupt := range []bool{false, true} {
		exe := payload(t, "5.1.0", "PANGEA/PANGEA.exe")
		if corrupt {
			payloadHash = checksum([]byte("bad"))
		}
		var stageName string
		var count int64
		err := l.installWithProgress(exe, func(stage string, done, total int64) {
			stageName, count = stage, done
		})
		if err == nil || (corrupt && stageName != "verify") || (!corrupt && (stageName != "files" || count != 3)) {
			t.Fatalf("corrupt=%t err=%v last=%s %d", corrupt, err, stageName, count)
		}
		expectState(t, l, before)
	}
}

func TestInstallProgressIsOptionalAndBounded(t *testing.T) {
	l := fixture(t)
	exe := payload(t, "5.1.0")
	dir := filepath.Dir(exe)
	path := filepath.Join(dir, "progress.txt")
	// Ordinary Setup and /S produce no external progress files.
	must(t, l.install(exe))
	missing(t, path)
	report := newInstallReporter(dir)
	report("verify", 541, 1000)
	report("verify", 549, 1000)
	expectFile(t, path, "verify 541 1000\n")
	report("files", 54, 100)
	expectFile(t, path, "files 54 100\n")
	for _, bad := range []string{"", "files", "files 3 2", "verify -1 100", "verify 1 0", "verify 123 4294967296", "other 1 100"} {
		if _, _, ok := progressLabel(bad); ok {
			t.Fatalf("invalid progress %q", bad)
		}
	}
	for _, value := range []string{"verify 27 50", "files 540 1000"} {
		if s, p, ok := progressLabel(value); !ok || p != 54 || !strings.Contains(s, "54%") {
			t.Fatalf("wrong percentage: %q", s)
		}
	}
	if _, p, ok := progressLabel("apply 0 0"); !ok || p != -1 {
		t.Fatal("must not display invented progress for finalization")
	}
	must(t, os.Remove(path))
	must(t, os.Mkdir(path, 0700))
	must(t, l.installWithProgress(payload(t, "5.1.1"), newInstallReporter(dir)))
}
