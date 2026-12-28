package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

func message(text string) {
	user := syscall.NewLazyDLL(filepath.Join(os.Getenv("SystemRoot"), "System32", "user32.dll"))
	title, _ := syscall.UTF16PtrFromString("PANGEA Desktop")
	content, _ := syscall.UTF16PtrFromString(text)
	user.NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(content)), uintptr(unsafe.Pointer(title)), 48)
}

func restoreDisplayVersion(v string) {
	// RegSetKeyValueW updates the existing HKCU uninstall entry only.
	dll := syscall.NewLazyDLL(filepath.Join(os.Getenv("SystemRoot"), "System32", "advapi32.dll"))
	sub, _ := syscall.UTF16PtrFromString(`Software\Microsoft\Windows\CurrentVersion\Uninstall\PANGEADesktop`)
	key, _ := syscall.UTF16PtrFromString("DisplayVersion")
	value, _ := syscall.UTF16FromString(v)
	dll.NewProc("RegSetKeyValueW").Call(uintptr(syscall.HKEY_CURRENT_USER), uintptr(unsafe.Pointer(sub)), uintptr(unsafe.Pointer(key)), syscall.REG_SZ, uintptr(unsafe.Pointer(&value[0])), uintptr(2*len(value)))
}

func execute(mode string, args []string) error {
	local, err := os.UserCacheDir()
	if err != nil || !filepath.IsAbs(local) || !direct(local) {
		return invalid
	}
	exe, e := os.Executable()
	if e != nil {
		return e
	}
	legacy := layout{filepath.Join(local, "Programs", "PANGEA"), filepath.Join(local, "PANGEA-Data")}
	var l layout
	switch mode {
	case "--progress":
		if len(args) != 0 || !strings.EqualFold(filepath.Base(exe), "manager.exe") {
			return invalid
		}
		return watchSetup(filepath.Dir(exe))
	case "--validate", "--install", "--install-update", "--uninstall":
		if len(args) != 2 || !strings.EqualFold(filepath.Base(exe), "manager.exe") {
			return invalid
		}
		l = layout{args[0], args[1]}
		if mode == "--uninstall" {
			registered, _, err := readInstallation(l.root, legacy)
			if err != nil || !l.same(registered) {
				return invalid
			}
		} else {
			if err := l.validateInstall(legacy); err != nil || mode == "--validate" {
				return err
			}
			if err := ensureTree(l.data); err != nil {
				return err
			}
		}
	case "--open", "--check", "--verify":
		if len(args) != 0 || !strings.EqualFold(filepath.Base(exe), "PANGEA.exe") {
			return invalid
		}
		l, _, e = readInstallation(filepath.Dir(exe), legacy)
		if e != nil {
			return e
		}
	default:
		return invalid
	}
	if !l.validLocations() || !direct(l.data) {
		return invalid
	}
	lockPath, _ := syscall.UTF16PtrFromString(filepath.Join(l.data, "manager.lock"))
	// Kernel lifetime, cross-session, no stale PID files or forced shutdowns.
	handle, e := syscall.CreateFile(lockPath, syscall.GENERIC_READ|syscall.GENERIC_WRITE, 0, nil, syscall.OPEN_ALWAYS, syscall.FILE_ATTRIBUTE_NORMAL|syscall.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if e != nil {
		if errors.Is(e, syscall.Errno(32)) {
			return inUse
		}
		return e
	}
	defer syscall.CloseHandle(handle)
	if mode == "--install" || mode == "--install-update" {
		if err := ensureTree(l.root); err != nil {
			return err
		}
		if err := ensureDir(l.dir("")); err != nil {
			return err
		}
		if mode == "--install-update" {
			return l.installWithProgress(exe, newInstallReporter(filepath.Dir(exe)))
		}
		return l.install(exe)
	}
	if !direct(l.root) || !direct(filepath.Join(l.root, "versions")) {
		return invalid
	}
	if mode == "--uninstall" {
		return l.remove()
	}
	if !strings.EqualFold(exe, filepath.Join(l.root, "PANGEA.exe")) {
		return invalid
	}
	s, e := l.load()
	if e != nil {
		return e
	}
	code, e := l.launch(s, mode, l.runVersion, func(v string) {
		restoreDisplayVersion(v)
		if mode == "--open" {
			message("新版未能启动，正在恢复 PANGEA Desktop " + v + "。")
		}
	})
	if e != nil {
		return e
	}
	if code == approvedUpdate {
		current, e := l.load()
		if e != nil {
			return e
		}
		path, e := verifiedSetup(l.data, version(current.Active))
		if e != nil {
			return e
		}
		if e = os.Remove(filepath.Join(updateDir(l.data), "pending.json")); e != nil {
			return e
		}
		// The app's job has exited. Setup is launched independently of it.
		cmd := exec.Command(path, "/S", "/RESTARTPANGEA")
		cmd.Dir = filepath.Dir(path)
		if e = cmd.Start(); e != nil {
			return e
		}
		cmd.Process.Release()
	}
	return nil
}

func main() {
	mode := "--open"
	args := os.Args[1:]
	if len(args) > 0 {
		mode, args = args[0], args[1:]
	}
	if e := execute(mode, args); e != nil {
		if errors.Is(e, inUse) {
			if mode == "--open" {
				message("工作台或安装程序正在运行，请先完成当前操作。")
			}
			os.Exit(10)
		}
		if mode == "--open" {
			message("启动或更新未完成，请检查数据目录中的状态记录。可重新运行最新版安装程序进行修复。")
		}
		os.Exit(1)
	}
}
