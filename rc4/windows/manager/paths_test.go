package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCustomLocationsSurviveUpgradeRollbackRemovalAndReinstall(t *testing.T) {
	legacy := fixture(t)
	root := filepath.Dir(legacy.data)
	l := layout{filepath.Join(root, "程序 文件", "PANGEA"), filepath.Join(root, "工作 区", "独立数据")}
	must(t, l.validateInstall(legacy))
	missing(t, l.root)
	missing(t, l.data)
	must(t, ensureTree(l.data))
	put(t, filepath.Join(l.data, "manager.lock"), "")
	must(t, ensureTree(l.root))
	must(t, ensureDir(l.dir("")))
	must(t, l.validateInstall(legacy))
	first := promote(t, l, stage(t, l, "5.0.1"))
	run := filepath.Join(l.data, "instances", "workbench", "work", "pangea-data", "runs", "report.md")
	put(t, run, "retained")
	check := func() {
		t.Helper()
		got, _, err := readInstallation(l.root, legacy)
		must(t, err)
		if got != l {
			t.Fatalf("lost layout: %+v", got)
		}
		must(t, l.validateInstall(legacy))
		expectFile(t, run, "retained")
	}
	check()
	other := layout{l.root, legacy.data}
	if other.validateInstall(legacy) == nil || other.remove() == nil {
		t.Fatal("accepted replacement data root")
	}
	upgrade := stage(t, l, "5.1.0")
	check()
	_, err := l.launch(upgrade, "--open", func(id, mode string, ready func() error) (int, error) {
		if id == upgrade.Pending {
			return 1, invalid
		}
		if id != first.Active {
			t.Fatal("did not restore the previous installation")
		}
		return 0, nil
	}, func(string) {})
	must(t, err)
	check()
	promote(t, l, stage(t, l, "5.1.1"))
	check()
	must(t, l.remove())
	must(t, l.validateInstall(legacy))
	must(t, ensureDir(l.dir("")))
	promote(t, l, stage(t, l, "5.2.0"))
	check()
	missing(t, filepath.Join(legacy.root, "current.json"))
}

func TestLegacyInstallBindsOriginalDirectories(t *testing.T) {
	legacy := fixture(t)
	active := promote(t, legacy, stage(t, legacy, "5.0.0"))
	// 5.0.0 persisted only the version pointer.
	old, err := json.Marshal(active)
	must(t, err)
	put(t, filepath.Join(legacy.root, "current.json"), string(old))
	must(t, legacy.validateInstall(legacy))
	original, oldState, err := readInstallation(legacy.root, legacy)
	must(t, err)
	if original != legacy || oldState != active {
		t.Fatal("legacy profile was changed")
	}
	if (layout{legacy.root, legacy.data + "-other"}).validateInstall(legacy) == nil {
		t.Fatal("redirected existing legacy data")
	}
	other := filepath.Join(filepath.Dir(legacy.data), "copy")
	put(t, filepath.Join(other, "current.json"), string(old))
	if _, _, err := readInstallation(other, legacy); err == nil {
		t.Fatal("accepted unbound state outside original installation")
	}
	stage(t, legacy, "5.3.0")
	got, _, err := readInstallation(legacy.root, layout{})
	must(t, err)
	if got != legacy {
		t.Fatal("upgrade did not persist both original directories")
	}
}

func TestInvalidLocationsRejectedBeforeCreation(t *testing.T) {
	legacy := fixture(t)
	root := filepath.Dir(legacy.data)
	p := filepath.Join(root, "App")
	d := filepath.Join(root, "Data")
	sep := string(filepath.Separator)
	occupied := filepath.Join(root, "user files")
	put(t, filepath.Join(occupied, "work.txt"), "original")
	for _, l := range []layout{
		{p, p}, {p, strings.ToUpper(p)}, {p, filepath.Join(p, "data")},
		{filepath.Join(d, "app"), d}, {p, ""}, {"relative", d},
		{filepath.VolumeName(p) + sep, d}, {p + sep + ".." + sep + "other", d},
		{p + ";path", d}, {p, d + ";"}, {p + " ", d}, {p, d + "."}, {p, d + ":other"},
		{occupied, d}, {p, occupied}, {filepath.Join(occupied, "work.txt", "bin"), d},
	} {
		if err := l.validateInstall(legacy); err == nil {
			t.Errorf("accepted invalid layout %+v", l)
		}
	}
	missing(t, p)
	missing(t, d)
	expectFile(t, filepath.Join(occupied, "work.txt"), "original")
	if err := (layout{p, p + "-data"}).validateInstall(legacy); err != nil {
		t.Fatalf("sibling directories should work: %v", err)
	}
}

func TestRedirectedAncestorBlockedBeforeDirectoryCreation(t *testing.T) {
	legacy := fixture(t)
	root := filepath.Dir(legacy.data)
	other, link := filepath.Join(root, "other"), filepath.Join(root, "link")
	must(t, os.Mkdir(other, 0700))
	if err := os.Symlink(other, link); err != nil {
		t.Skip(err)
	}
	target := filepath.Join(link, "nested", "data")
	if (layout{legacy.root, target}).validateInstall(legacy) == nil || ensureTree(target) == nil {
		t.Fatal("followed a redirected ancestor")
	}
	missing(t, filepath.Join(other, "nested"))
}

func TestRepairDamagedInstallationPointer(t *testing.T) {
	for _, original := range []string{"missing", "", "{broken", "{}"} {
		for _, legacy := range []bool{false, true} {
			t.Run(original, func(t *testing.T) {
				l := fixture(t)
				put(t, filepath.Join(l.data, "manager.lock"), "")
				file := filepath.Join(l.data, "project", "result.json")
				put(t, file, "untouched")
				good := promote(t, l, stage(t, l, "5.1.0"))
				if legacy {
					must(t, os.Remove(filepath.Join(l.root, "last-good.json")))
				}
				current := filepath.Join(l.root, "current.json")
				if original == "missing" {
					must(t, os.Remove(current))
				} else {
					put(t, current, original)
				}
				bad := layout{l.root, l.data + "-other"}
				if l.repairIndex(bad, "5.1.0") == nil || l.repairIndex(l, "9.0.0") == nil {
					t.Fatal("accepted mismatched binding or downgrade")
				}
				must(t, l.repairIndex(l, "5.1.0"))
				if legacy {
					expectState(t, l, state{Pending: good.Active})
					missing(t, filepath.Join(l.root, "last-good.json"))
				} else {
					expectState(t, l, good)
				}
				must(t, l.validateInstall(l))
				promote(t, l, stage(t, l, "5.2.0"))
				must(t, l.remove())
				missing(t, filepath.Join(l.root, "last-good.json"))
				expectFile(t, file, "untouched")
			})
		}
	}
}

func TestRepairKeepsLastHealthyVersionAndRejectsUnknownOwnership(t *testing.T) {
	l := fixture(t)
	put(t, filepath.Join(l.data, "manager.lock"), "")
	good := promote(t, l, stage(t, l, "5.1.0"))
	stage(t, l, "5.1.1")
	pointer := filepath.Join(l.root, "current.json")
	put(t, pointer, "{")
	must(t, l.repairIndex(l, "5.1.1"))
	expectState(t, l, good)
	put(t, pointer, "{")
	must(t, os.Remove(filepath.Join(l.dir(good.Active), ".pangea-version")))
	if l.repairIndex(l, "5.1.0") == nil {
		t.Fatal("recovered an unowned version")
	}
	expectFile(t, pointer, "{")
}

func TestLegacyRepairDoesNotPromoteOrPruneAnUntriedUpgrade(t *testing.T) {
	l := fixture(t)
	lock := filepath.Join(l.data, "manager.lock")
	good := promote(t, l, stage(t, l, "5.0.1"))
	candidate := stage(t, l, "5.0.2")
	must(t, os.Remove(filepath.Join(l.root, "last-good.json")))
	pointer := filepath.Join(l.root, "current.json")
	must(t, os.Remove(pointer))
	if l.repairIndex(l, "5.0.2") == nil {
		t.Fatal("missing original lock")
	}
	missing(t, lock)
	put(t, lock, "")
	put(t, pointer, `{"data":"elsewhere","trying":"bad"}`)
	if l.repairIndex(l, "5.0.2") == nil {
		t.Fatal("rebound redirected installation")
	}
	must(t, os.Remove(pointer))
	must(t, l.repairIndex(l, "5.0.2"))
	expectState(t, l, state{Pending: candidate.Pending})
	missing(t, filepath.Join(l.root, "last-good.json"))
	next := stage(t, l, "5.0.3")
	if next.Active != "" {
		t.Fatal("unverified rollback was selected")
	}
	must(t, l.check(good.Active))
	must(t, l.check(candidate.Pending))
	missing(t, filepath.Join(l.root, "last-good.json"))
	promote(t, l, next)
}
