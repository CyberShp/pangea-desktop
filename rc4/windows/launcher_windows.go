// Version-local host launcher. Do not resolve node or an agent
// via the caller's PATH, cmd, file associations or the working directory.
package main

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

func message(text string, style uintptr) {
	user := syscall.NewLazyDLL(filepath.Join(os.Getenv("SystemRoot"), "System32", "user32.dll"))
	title, _ := syscall.UTF16PtrFromString("PANGEA Desktop")
	body, _ := syscall.UTF16PtrFromString(text)
	user.NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(body)), uintptr(unsafe.Pointer(title)), style)
}

// The launcher owns an independent, non-inheritable job handle. Attach before
// creating Node so even a crash between spawning and the first IPC message
// tears down this launcher's descendants. Never open or modify another job.
func containLauncher() bool {
	k := syscall.NewLazyDLL(filepath.Join(os.Getenv("SystemRoot"), "System32", "kernel32.dll"))
	job, _, _ := k.NewProc("CreateJobObjectW").Call(0, 0)
	if job == 0 {
		return false
	}
	// JOBOBJECT_EXTENDED_LIMIT_INFORMATION, Windows x64.
	var limits [18]uint64
	limits[2] = 0x2000 // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	ok, _, _ := k.NewProc("SetInformationJobObject").Call(job, 9, uintptr(unsafe.Pointer(&limits[0])), unsafe.Sizeof(limits))
	if ok != 0 {
		proc, _, _ := k.NewProc("GetCurrentProcess").Call()
		ok, _, _ = k.NewProc("AssignProcessToJobObject").Call(job, proc)
		if ok != 0 {
			return true
		} // keep this handle until process teardown
	}
	syscall.CloseHandle(syscall.Handle(job))
	return false
}

func main() {
	token := os.Getenv("PANGEA_BOOT_TOKEN")
	quiet := token != "" || (len(os.Args) == 2 && (os.Args[1] == "--check" || os.Args[1] == "--check-dual-start"))
	// A stable data root, separate from all portable builds. Self-tests create separate instances.
	exe, err := os.Executable()
	cache, cacheErr := os.UserCacheDir()
	if err != nil || cacheErr != nil || !filepath.IsAbs(cache) {
		if !quiet {
			message("无法定位隔离目录。", 16)
		}
		os.Exit(1)
	}
	base := filepath.Join(filepath.Dir(exe), "rc4")
	root := filepath.Join(cache, "PANGEA-Data")
	if token != "" {
		root = os.Getenv("PANGEA_INSTALLED_DATA")
		if !filepath.IsAbs(root) || filepath.Clean(root) != root || filepath.Dir(root) == root {
			os.Exit(1)
		}
	}
	mode := "--open"
	checkOnly := strings.EqualFold(filepath.Base(exe), "PANGEA-Check.exe")
	if checkOnly {
		mode = "--self-test"
	}
	if len(os.Args) == 2 {
		mode = os.Args[1]
	}
	switch mode {
	case "--check":
		mode = "--self-test"
	case "--open", "--check-dual-start", "--self-test", "--verify":
	default:
		os.Exit(2)
	}
	if len(os.Args) > 2 || (checkOnly && mode != "--self-test") {
		os.Exit(2)
	}
	cmd := exec.Command(filepath.Join(base, "node", "bin", "node.exe"), filepath.Join(base, "native", "portable.mjs"), mode)
	cmd.Dir = base
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	// Native Node modules can fail during teardown with NUL output handles.
	// Drain private pipes without retaining output or forwarding credentials.
	// A descendant holding a pipe must not keep the launcher alive indefinitely.
	cmd.Stdout, cmd.Stderr = io.Discard, io.Discard
	cmd.WaitDelay = 5 * time.Second
	cmd.Env = []string{"PANGEA_BOOT_TOKEN=" + token, "SystemRoot=" + os.Getenv("SystemRoot"), "PANGEA_RC4_DATA=" + root, "HOME=" + root, "USERPROFILE=" + root,
		"LOCALAPPDATA=" + filepath.Join(root, "local"), "APPDATA=" + filepath.Join(root, "roaming"),
		"TEMP=" + root, "TMP=" + root}
	if mode == "--open" || mode == "--check-dual-start" {
		// Optional explicit integration-only config. No inherited production profile.
		if value := os.Getenv("PANGEA_RC4_ACP_CONFIG"); value != "" {
			cmd.Env = append(cmd.Env, "PANGEA_ACP_RUNTIME_CONFIG="+value)
		}
	}
	if mode == "--open" {
		for _, key := range []string{
			"PANGEA_TEAM_CONNECTION", "PANGEA_TEAM_KNOWLEDGE_DIR", "PANGEA_TEAM_KNOWLEDGE_ROLE", "PANGEA_TEAM_KNOWLEDGE_ID",
			"PANGEA_REQUIRE_TERMINAL_PROOF", "PANGEA_REQUIRE_VERIFIED_GUIDES",
			"PANGEA_PRECISION_MODEL", "PANGEA_PRECISION_OPENCODE", "PANGEA_PRECISION_UV", "PANGEA_PRECISION_WHEELHOUSE",
		} {
			if value := strings.TrimSpace(os.Getenv(key)); value != "" {
				cmd.Env = append(cmd.Env, key+"="+value)
			}
		}
	}
	if !containLauncher() {
		if !quiet {
			message("无法隔离应用进程树，未开始读写。", 16)
		}
		os.Exit(3)
	}
	code := 0
	if err := cmd.Run(); err != nil {
		code = 1
		if e, ok := err.(*exec.ExitError); ok && e.ExitCode() > 0 {
			code = e.ExitCode()
		}
		if !quiet {
			message("操作未完成，请查看隔离目录下的状态记录。\r\n"+root, 16)
		}
	} else if !quiet && mode != "--open" {
		message("操作已完成，记录位于\r\n"+root, 64)
	}
	os.Exit(code)
}
