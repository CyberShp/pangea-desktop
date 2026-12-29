package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

// Persist the two roots with the version pointer. Setup also registers them
// for subsequent invocations, but a moved launcher may not bind a new profile.
type installation struct {
	state
	Program string `json:"program"`
	Data    string `json:"data"`
}

func (l layout) same(other layout) bool {
	return strings.EqualFold(l.root, other.root) && strings.EqualFold(l.data, other.data)
}

func readInstallation(root string, legacy layout) (layout, state, error) {
	body, err := small(filepath.Join(root, "current.json"))
	if err != nil {
		return layout{}, state{}, err
	}
	var doc installation
	if json.Unmarshal(body, &doc) != nil || !doc.valid() {
		return layout{}, state{}, invalid
	}
	l := layout{doc.Program, doc.Data}
	// The original 5.0.0 launcher always used these exact two locations.
	if l == (layout{}) && strings.EqualFold(root, legacy.root) {
		l = legacy
	}
	if !strings.EqualFold(root, l.root) || l.data == "" {
		return layout{}, state{}, invalid
	}
	return l, doc.state, nil
}

func validLocation(path string) bool {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || filepath.Dir(path) == path {
		return false
	}
	volume := filepath.VolumeName(path)
	// Windows uses a drive letter. Refuse UNC and device paths. Native tests
	// on other platforms use their own absolute temporary directories.
	if volume != "" && (len(volume) != 2 || volume[1] != ':') {
		return false
	}
	rel := path[len(volume)+1:]
	if !filepath.IsLocal(rel) || strings.ContainsAny(rel, ";<>:\"|?*\r\n") {
		return false
	}
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if strings.HasSuffix(part, " ") || strings.HasSuffix(part, ".") {
			return false
		}
	}
	return true
}

func (l layout) validLocations() bool {
	if !validLocation(l.root) || !validLocation(l.data) {
		return false
	}
	a := strings.ToLower(l.root) + string(filepath.Separator)
	b := strings.ToLower(l.data) + string(filepath.Separator)
	return !strings.HasPrefix(a, b) && !strings.HasPrefix(b, a)
}

// Check the existing ancestor before creating any of the requested directories.
func existingParent(path string) bool {
	for {
		_, err := os.Lstat(path)
		if !os.IsNotExist(err) {
			return err == nil && direct(path)
		}
		parent := filepath.Dir(path)
		if parent == path {
			return false
		}
		path = parent
	}
}

func ensureTree(path string) error {
	if !existingParent(path) {
		return invalid
	}
	if err := os.MkdirAll(path, 0700); err != nil {
		return err
	}
	if !direct(path) {
		return invalid
	}
	return nil
}

func emptyOrMissing(path string) bool {
	dir, err := os.ReadDir(path)
	return os.IsNotExist(err) || (err == nil && len(dir) == 0)
}

// This is also the read-only preflight run when leaving the locations page.
func (l layout) validateInstall(legacy layout) error {
	if !l.validLocations() || !existingParent(l.root) || !existingParent(l.data) {
		return invalid
	}
	current, _, err := readInstallation(l.root, legacy)
	if err == nil {
		if !l.same(current) || !direct(l.data) {
			return invalid
		}
		return nil
	}
	if !os.IsNotExist(err) {
		return err
	}
	// A failed first extraction can leave an empty versions folder.
	if !emptyOrMissing(l.root) {
		files, err := os.ReadDir(l.root)
		if err != nil || len(files) != 1 || files[0].Name() != "versions" ||
			!direct(l.dir("")) || !emptyOrMissing(l.dir("")) {
			return invalid
		}
	}
	if !emptyOrMissing(l.data) {
		// Uninstall leaves the original user data and lock file intact.
		lock, err := os.Lstat(filepath.Join(l.data, "manager.lock"))
		if err != nil || !lock.Mode().IsRegular() {
			return invalid
		}
	}
	return nil
}

// Called under manager.lock, after Setup has bound the registered program and
// data roots. The launcher never guesses its installation from directory names.
func (l layout) repairIndex(registered layout, display string) error {
	if !l.same(registered) || !l.validLocations() || !direct(l.root) || !direct(l.data) || !direct(l.dir("")) ||
		!validVersion(display) || !validVersion(setupVersion) || newer(display, setupVersion) {
		return invalid
	}
	for _, file := range []string{filepath.Join(l.root, "PANGEA.exe"), filepath.Join(l.data, "manager.lock")} {
		info, err := os.Lstat(file)
		if err != nil || !info.Mode().IsRegular() {
			return invalid
		}
	}
	pointer := filepath.Join(l.root, "current.json")
	data, err := small(pointer)
	if err == nil {
		// Read bindings independently: a malformed version field must never
		// conceal an explicit path conflict in an otherwise valid JSON object.
		if json.Valid(data) {
			var paths struct{ Program, Data string }
			if json.Unmarshal(data, &paths) != nil ||
				paths.Program != "" && !strings.EqualFold(paths.Program, l.root) ||
				paths.Data != "" && !strings.EqualFold(paths.Data, l.data) {
				return invalid
			}
			if _, _, err := readInstallation(l.root, layout{}); err == nil {
				return invalid
			}
		}
	} else if !os.IsNotExist(err) {
		st, e := os.Lstat(pointer)
		if e != nil || !st.Mode().IsRegular() || st.Size() != 0 {
			return invalid
		}
	}
	var restored state
	last, err := small(filepath.Join(l.root, "last-good.json"))
	if err == nil {
		var doc installation
		if json.Unmarshal(last, &doc) != nil || !doc.valid() || doc.Pending != "" ||
			!l.same(layout{doc.Program, doc.Data}) || l.check(doc.Active) != nil {
			return invalid
		}
		restored = doc.state
	} else if os.IsNotExist(err) {
		// Before last-good.json existed the registered version must match
		// precisely one installer-owned version with a readable manifest.
		entries, e := os.ReadDir(l.dir(""))
		if e != nil {
			return e
		}
		for _, entry := range entries {
			if version(entry.Name()) == display && l.check(entry.Name()) == nil {
				// Registration precedes first boot. This is a candidate, not
				// proof of a healthy launch or a safe rollback target.
				if restored.Pending != "" {
					return invalid
				}
				restored.Pending = entry.Name()
			}
		}
	} else {
		return err
	}
	if !restored.valid() || newer(version(restored.Active), setupVersion) {
		return invalid
	}
	if len(data) > 0 {
		if err := atomicWrite(filepath.Join(l.root, "current.broken-"+nonce()+".json"), strings.NewReader(string(data))); err != nil {
			return err
		}
	}
	return l.save(restored)
}
