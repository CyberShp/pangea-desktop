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
	le.PutUint32(data[18:], motionWidth)
	le.PutUint32(data[22:], ^uint32(motionHeight*motionFrames-1))
	le.PutUint16(data[26:], 1)
	le.PutUint16(data[28:], 24)
	// Uniform first two frames remain unambiguous at any desktop DPI.
	for i := 54; i < 54+motionStride; i += 3 {
		data[i+2] = 255
		data[i+motionStride+1] = 255
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestProgressMotionStrip(t *testing.T) {
	path := testProgressStrip(t)
	strip := readMotionStrip(path)
	if strip == nil || int32(binary.LittleEndian.Uint32(strip[22:])) != -motionHeight ||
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

func TestProgressPixels(t *testing.T) {
	getPixel := syscall.NewLazyDLL(filepath.Join(os.Getenv("SystemRoot"), "System32", "gdi32.dll")).NewProc("GetPixel")
	err := withProgressSurface(testProgressStrip(t), func(s progressSurface) error {
		pixel := func(x, y uintptr) uintptr {
			color, _, _ := getPixel.Call(s.dc, x*s.width/480, y*s.height/320)
			if uint32(color) == 0xffffffff {
				t.Fatal("GetPixel failed")
			}
			return color
		}
		progress := func(x uintptr) bool { return pixel(x, 279) == 0xee7814 }
		s.draw("正在安装", 25, 0)
		if pixel(3, 3) != 0x0000ff || pixel(476, 189) != 0x0000ff || pixel(4, 195) != 0xfcf8f5 {
			t.Fatal("expected a full-width panorama above the light progress panel")
		}
		if pixel(240, 99) != 0x0000ff || !progress(120) || pixel(240, 279) != 0xf3e3d8 || progress(360) {
			t.Fatal("expected first red frame and a quarter of the track")
		}
		s.draw("正在安装", 75, 50)
		if pixel(240, 99) != 0x00ff00 || !progress(240) || progress(360) {
			t.Fatal("expected second green frame and three quarters of the track")
		}
		s.draw("正在启动", -1, 800)
		if progress(120) || !progress(360) {
			t.Fatal("indeterminate light should reach the right end")
		}
		s.draw("正在启动", -1, 4000)
		if pixel(240, 99) != 0x0000ff {
			t.Fatal("animation did not return to the first frame after four seconds")
		}
		s.draw("正在启动", -1, -1)
		if progress(120) || progress(360) || pixel(240, 99) != 0x0000ff {
			t.Fatal("reduced motion should suppress the sweep and freeze the city")
		}
		s.draw("正在安装", 100, -1)
		if !progress(360) {
			t.Fatal("reduced motion must still report measured progress")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
