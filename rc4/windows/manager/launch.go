package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

const approvedUpdate = 12

// A successful process spawn is not a successful first boot. The receipt
// is written only after the host, original workbench and Electron are ready.
func (l layout) runVersion(id, mode string, onReady func() error) (int, error) {
	if e := l.check(id); e != nil {
		return 1, e
	}
	token := nonce()
	marker := filepath.Join(l.data, ".ready-"+token)
	defer os.Remove(marker)
	cmd := exec.Command(filepath.Join(l.dir(id), "PANGEA.exe"), mode)
	cmd.Dir = l.dir(id)
	cmd.Env = append(os.Environ(), "PANGEA_BOOT_TOKEN="+token, "PANGEA_INSTALLED_DATA="+l.data)
	if err := cmd.Start(); err != nil {
		return 1, err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	var confirmErr error
	checkReady := func() {
		if onReady != nil {
			if b, e := small(marker); e == nil && string(b) == token {
				confirmErr = onReady()
				onReady = nil
			}
		}
	}
	for {
		select {
		case <-ticker.C:
			checkReady()
			if onReady == nil {
				ticker.Stop()
			}
		case e := <-done:
			checkReady()
			if confirmErr != nil {
				return 1, confirmErr
			}
			if onReady != nil {
				return 1, invalid
			}
			if e == nil {
				return 0, nil
			}
			var exit *exec.ExitError
			if mode == "--open" && errors.As(e, &exit) && exit.ExitCode() == approvedUpdate {
				return approvedUpdate, nil
			}
			return 1, e
		}
	}
}

type runFunc func(string, string, func() error) (int, error)

func (l layout) launch(s state, mode string, run runFunc, rollback func(string)) (int, error) {
	if mode == "--check" {
		id := s.Active
		if s.Pending != "" {
			id = s.Pending
		}
		return run(id, mode, nil)
	}
	if s.Pending != "" {
		if !s.Trying || s.Active == "" {
			s.Trying = true
			if err := l.save(s); err != nil {
				return 1, err
			}
			healthy := false
			code, err := run(s.Pending, mode, func() error {
				if err := l.save(s.promoted()); err != nil {
					return err
				}
				healthy = true
				return nil
			})
			// A later failure after a healthy launch must not roll back user work.
			if healthy || s.Active == "" {
				return code, err
			}
		}
		if err := l.check(s.Active); err != nil {
			return 1, err
		}
		s = s.reverted()
		if err := l.save(s); err != nil {
			return 1, err
		}
		rollback(version(s.Active))
	}
	l.prune(s)
	releaseCache(l.data, version(s.Active))
	return run(s.Active, mode, nil)
}
