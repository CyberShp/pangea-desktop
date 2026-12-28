package main

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"unsafe"
)

func testProgressStrip(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "motion.bmp")
	data := make([]byte, 54+motionStride*motionFrames)
	copy(data, "BM")
	le := binary.LittleEndian
	le.PutUint32(data[2:], uint32(len(data)))
	le.PutUint32(data[10:], 54)
	le.PutUint32(data[14:], 40)
	le.PutUint32(data[18:], motionSide)
	le.PutUint32(data[22:], ^uint32(motionSide*motionFrames-1))
	le.PutUint16(data[26:], 1)
	le.PutUint16(data[28:], 24)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestProgressMotionStrip(t *testing.T) {
	path := testProgressStrip(t)
	strip := readMotionStrip(path)
	if strip == nil || int32(binary.LittleEndian.Uint32(strip[22:])) != -motionSide ||
		binary.LittleEndian.Uint32(strip[34:]) != motionStride {
		t.Fatal("expected a one-frame DIB header")
	}
	if err := os.Truncate(path, 54+motionStride); err != nil {
		t.Fatal(err)
	}
	if readMotionStrip(path) != nil {
		t.Fatal("truncated sprite strip must use the static fallback")
	}
}

func TestProgressWindow(t *testing.T) {
	user := syscall.NewLazyDLL(filepath.Join(os.Getenv("SystemRoot"), "System32", "user32.dll"))
	title, _ := syscall.UTF16PtrFromString("PANGEA Desktop 更新")
	for _, motion := range []string{testProgressStrip(t), filepath.Join(t.TempDir(), "missing.bmp")} {
		calls, shown := 0, 0
		var hwnd uintptr
		status := func() (string, int, bool) {
			calls++
			switch calls {
			case 1:
				return "正在准备", -1, false
			case 2:
				return "正在安装 · 42%", 42, false
			case 3:
				return "正在启动", -1, false
			}
			return "", 0, true
		}
		err := runProgress(motion, status, func() {
			shown++
			hwnd, _, _ = user.NewProc("FindWindowW").Call(0, uintptr(unsafe.Pointer(title)))
			if visible, _, _ := user.NewProc("IsWindowVisible").Call(hwnd); visible == 0 {
				t.Error("ready callback called before visible window")
			}
		})
		if err != nil || calls != 4 || shown != 1 {
			t.Fatalf("err=%v, status calls=%d, ready calls=%d", err, calls, shown)
		}
		if live, _, _ := user.NewProc("IsWindow").Call(hwnd); live != 0 {
			t.Error("native window leaked after Setup finished")
		}
	}
}
