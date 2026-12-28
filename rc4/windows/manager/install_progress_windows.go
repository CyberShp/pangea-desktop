package main

import (
	"os"
	"path/filepath"
	"strconv"
	"syscall"
)

// The progress process never acquires manager.lock. Its lifetime is bounded
// by Setup, including early aborts and externally interrupted installations.
func watchSetup(dir string) error {
	parent, err := syscall.OpenProcess(syscall.SYNCHRONIZE, false, uint32(os.Getppid()))
	if err != nil {
		return err
	}
	defer syscall.CloseHandle(parent)

	closeFile := filepath.Join(dir, "close.progress")
	restartFile := filepath.Join(dir, "restart.progress")
	path := filepath.Join(dir, "progress.txt")
	label, percent := "正在准备安装 "+setupVersion, -1
	status := func() (string, int, bool) {
		result, err := syscall.WaitForSingleObject(parent, 0)
		if err != nil || result != syscall.WAIT_TIMEOUT {
			return "", -1, true
		}
		if _, err := os.Stat(closeFile); !os.IsNotExist(err) {
			return "", -1, true
		}
		if _, err := os.Stat(restartFile); err == nil {
			return "正在重新打开 PANGEA Desktop", -1, false
		}
		if data, err := small(path); err == nil {
			if s, p, ok := progressLabel(string(data)); ok {
				label, percent = s, p
			}
		}
		return label, percent, false
	}
	ready := func() {
		// Publish the PID only after the window has been shown, so Setup can
		// fall back to its own progress page if this process fails to start.
		tmp := filepath.Join(dir, "ready.tmp")
		if os.WriteFile(tmp, []byte(strconv.Itoa(os.Getpid())), 0600) == nil {
			_ = os.Rename(tmp, filepath.Join(dir, "ready.txt"))
		}
	}
	if _, _, done := status(); done {
		return nil
	}
	return runProgress(filepath.Join(dir, "motion.bmp"), status, ready)
}
