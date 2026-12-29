package main

import (
	"encoding/binary"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"time"
	"unsafe"
)

const (
	motionWidth   = 480
	motionHeight  = 192
	motionStride  = motionWidth * motionHeight * 3
	motionFrames  = 80
	motionFrameMS = 50
)

// motion.bmp is a top-down strip built with the installer. Give GDI a
// single-frame header and an in-bounds slice, never a length from the file.
func readMotionStrip(path string) []byte {
	const size = 54 + motionFrames*motionStride
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	// Avoid growing an io.ReadAll buffer while the installer is unpacking.
	info, err := f.Stat()
	if err != nil || info.Size() != size {
		return nil
	}
	b := make([]byte, size)
	if _, err := io.ReadFull(f, b); err != nil {
		return nil
	}
	le := binary.LittleEndian
	if string(b[:2]) != "BM" || le.Uint32(b[2:]) != size ||
		le.Uint32(b[10:]) != 54 || le.Uint32(b[14:]) != 40 ||
		le.Uint32(b[18:]) != motionWidth || int32(le.Uint32(b[22:])) != -motionHeight*motionFrames ||
		le.Uint16(b[26:]) != 1 || le.Uint16(b[28:]) != 24 || le.Uint32(b[30:]) != 0 {
		return nil
	}
	le.PutUint32(b[22:], ^uint32(motionHeight-1))
	le.PutUint32(b[34:], motionStride)
	return b
}

type progressRect struct{ left, top, right, bottom int32 }

type progressClass struct {
	style                              uint32
	proc                               uintptr
	classExtra, windowExtra            int32
	instance, icon, cursor, background uintptr
	menu, name                         *uint16
}

type progressSurface struct {
	dc, width, height uintptr
	draw              func(label string, percent int, elapsedMS int64)
}

// Keep all GDI resources scoped to the lifetime of the message loop. Tests
// can exercise the same compositor without reading the interactive desktop.
func withProgressSurface(motion string, use func(progressSurface) error) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	frames := readMotionStrip(motion)
	system := filepath.Join(os.Getenv("SystemRoot"), "System32")
	u := syscall.NewLazyDLL(filepath.Join(system, "user32.dll")).NewProc
	g := syscall.NewLazyDLL(filepath.Join(system, "gdi32.dll")).NewProc
	u("SetProcessDPIAware").Call()
	screen, _, _ := u("GetDC").Call(0)
	if screen == 0 {
		return invalid
	}
	defer u("ReleaseDC").Call(0, screen)
	dpi, _, _ := g("GetDeviceCaps").Call(screen, 88) // LOGPIXELSX
	scale := func(n int) uintptr { return (uintptr(n)*dpi + 48) / 96 }
	width, height := scale(480), scale(320)
	if width == 0 || height == 0 {
		return invalid
	}

	// Compose the whole frame offscreen, then present in one WM_PAINT.
	dc, _, _ := g("CreateCompatibleDC").Call(screen)
	if dc == 0 {
		return invalid
	}
	defer g("DeleteDC").Call(dc)
	bitmap, _, _ := g("CreateCompatibleBitmap").Call(screen, width, height)
	if bitmap == 0 {
		return invalid
	}
	defer g("DeleteObject").Call(bitmap)
	selectObject := g("SelectObject")
	old, _, _ := selectObject.Call(dc, bitmap)
	if old == 0 {
		return invalid
	}
	defer selectObject.Call(dc, old)

	font := func(size, weight uintptr) uintptr {
		face, _ := syscall.UTF16PtrFromString("Microsoft YaHei UI")
		h, _, _ := g("CreateFontW").Call(-size, 0, 0, 0, weight, 0, 0, 0, 1, 0, 0, 5, 0, uintptr(unsafe.Pointer(face)))
		return h
	}
	brand, detail, fallback := font(scale(17), 600), font(scale(13), 400), font(scale(92), 600)
	defer g("DeleteObject").Call(brand)
	defer g("DeleteObject").Call(detail)
	defer g("DeleteObject").Call(fallback)
	g("SetBkMode").Call(dc, 1)
	g("SetStretchBltMode").Call(dc, 4)
	g("SetBrushOrgEx").Call(dc, 0, 0, 0)
	drawText := u("DrawTextW")
	write := func(s string, face uintptr, top, bottom int, color uintptr) {
		ptr, err := syscall.UTF16PtrFromString(s)
		if err != nil {
			return
		}
		box := progressRect{int32(scale(16)), int32(scale(top)), int32(width - scale(16)), int32(scale(bottom))}
		prev, _, _ := selectObject.Call(dc, face)
		g("SetTextColor").Call(dc, color)
		drawText.Call(dc, uintptr(unsafe.Pointer(ptr)), ^uintptr(0), uintptr(unsafe.Pointer(&box)), 0x8825)
		selectObject.Call(dc, prev)
	}
	brush, _, _ := g("GetStockObject").Call(18) // DC_BRUSH
	fill := func(x, y, w, h, color uintptr) {
		box := progressRect{int32(x), int32(y), int32(x + w), int32(y + h)}
		g("SetDCBrushColor").Call(dc, color)
		u("FillRect").Call(dc, uintptr(unsafe.Pointer(&box)), brush)
	}
	drawBitmap := g("StretchDIBits")
	draw := func(label string, percent int, ms int64) {
		// GDI COLORREF uses 0x00BBGGRR.
		fill(0, 0, width, height, 0xfcf8f5)
		var rows uintptr
		if frames != nil {
			i := 54 + (max(ms, 0)/motionFrameMS%motionFrames)*motionStride
			rows, _, _ = drawBitmap.Call(dc, 0, 0, width, scale(motionHeight),
				0, 0, motionWidth, motionHeight, uintptr(unsafe.Pointer(&frames[i])), uintptr(unsafe.Pointer(&frames[14])), 0, 0xcc0020)
		}
		if rows == 0 || int32(rows) == -1 {
			write("P", fallback, 0, motionHeight, 0x663510)
		}
		write("P A N G E A", brand, 205, 237, 0x663510)
		write(label, detail, 237, 267, 0x5d3417)
		x, y, w, h := scale(76), scale(277), scale(328), scale(4)
		fill(x, y, w, h, 0xf3e3d8)
		if percent < 0 && ms >= 0 {
			// Unknown totals have a moving segment, never a guessed percentage.
			sweep := progressSweep(ms)
			fill(x+(w-w/4)*sweep/800, y, w/4, h, 0xee7814)
		} else if percent > 0 {
			fill(x, y, w*uintptr(min(percent, 100))/100, h, 0xee7814)
		}
	}
	return use(progressSurface{dc, width, height, draw})
}

// Only the temporary Setup helper runs this window. It holds no installation
// lock, starts no workbench and never needs the installed Electron files.
func runProgress(motion string, status func() (string, int, bool), ready func()) error {
	return withProgressSurface(motion, func(surface progressSurface) error {
		return surface.show(status, ready)
	})
}

func (surface progressSurface) show(status func() (string, int, bool), ready func()) error {
	label, percent, done := status()
	if done {
		return nil
	}
	system := filepath.Join(os.Getenv("SystemRoot"), "System32")
	u := syscall.NewLazyDLL(filepath.Join(system, "user32.dll")).NewProc
	g := syscall.NewLazyDLL(filepath.Join(system, "gdi32.dll")).NewProc
	mod, _, _ := syscall.NewLazyDLL(filepath.Join(system, "kernel32.dll")).NewProc("GetModuleHandleW").Call(0)
	dc, width, height := surface.dc, surface.width, surface.height
	var area progressRect
	ok, _, _ := u("SystemParametersInfoW").Call(0x30, 0, uintptr(unsafe.Pointer(&area)), 0) // SPI_GETWORKAREA
	if ok == 0 {
		return invalid
	}
	// SPI_GETCLIENTAREAANIMATION. Keep reporting measured progress even if
	// Windows animations are disabled, without looping the indeterminate bar.
	var animate int32 = 1
	u("SystemParametersInfoW").Call(0x1042, 0, uintptr(unsafe.Pointer(&animate)), 0)
	start := time.Now()
	draw := func() {
		ms := time.Since(start).Milliseconds()
		if animate == 0 {
			ms = -1
		}
		surface.draw(label, percent, ms)
	}
	draw()

	const (
		wmPaint   = 0x000f
		wmClose   = 0x0010
		wmHitTest = 0x0084
		wmTimer   = 0x0113
	)
	defaultProc := u("DefWindowProcW")
	var nextRead time.Time
	wndProc := syscall.NewCallback(func(hwnd, msg, wp, lp uintptr) uintptr {
		switch msg {
		case wmPaint:
			var paint [10]uint64 // PAINTSTRUCT, 72 bytes on amd64
			target, _, _ := u("BeginPaint").Call(hwnd, uintptr(unsafe.Pointer(&paint)))
			g("BitBlt").Call(target, 0, 0, width, height, dc, 0, 0, 0xcc0020)
			u("EndPaint").Call(hwnd, uintptr(unsafe.Pointer(&paint)))
			return 0
		case wmTimer:
			if time.Now().After(nextRead) {
				label, percent, done = status()
				if done {
					u("PostQuitMessage").Call(0)
					return 0
				}
				nextRead = time.Now().Add(90 * time.Millisecond)
			}
			draw()
			u("InvalidateRect").Call(hwnd, 0, 0)
			return 0
		case wmHitTest:
			return 2 // HTCAPTION allows dragging the borderless window.
		case wmClose:
			return 0 // Setup owns the transaction and closes the window.
		}
		v, _, _ := defaultProc.Call(hwnd, msg, wp, lp)
		return v
	})
	name, _ := syscall.UTF16PtrFromString("PangeaSetupProgress")
	title, _ := syscall.UTF16PtrFromString("PANGEA Desktop 更新")
	cursor, _, _ := u("LoadCursorW").Call(0, 32512)
	class := progressClass{proc: wndProc, instance: mod, cursor: cursor, name: name}
	atom, _, err := u("RegisterClassW").Call(uintptr(unsafe.Pointer(&class)))
	if atom == 0 {
		return err
	}
	defer u("UnregisterClassW").Call(uintptr(unsafe.Pointer(name)), mod)
	x := (area.left + area.right - int32(width)) / 2
	y := (area.top + area.bottom - int32(height)) / 2
	hwnd, _, err := u("CreateWindowExW").Call(0x40000, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(title)),
		0x80000000, uintptr(x), uintptr(y), width, height, 0, 0, mod, 0)
	if hwnd == 0 {
		return err
	}
	defer u("DestroyWindow").Call(hwnd)
	timer, _, err := u("SetTimer").Call(hwnd, 1, motionFrameMS, 0)
	if timer == 0 {
		return err
	}
	defer u("KillTimer").Call(hwnd, timer)
	u("ShowWindow").Call(hwnd, 5)
	// STARTUPINFO may have overridden the first ShowWindow call.
	if visible, _, _ := u("IsWindowVisible").Call(hwnd); visible == 0 {
		u("ShowWindow").Call(hwnd, 5)
	}
	if visible, _, _ := u("IsWindowVisible").Call(hwnd); visible == 0 {
		return invalid
	}
	u("UpdateWindow").Call(hwnd)
	ready()
	var msg [8]uint64 // MSG
	for {
		result, _, err := u("GetMessageW").Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(result) == -1 {
			return err
		}
		if result == 0 {
			return nil
		}
		u("DispatchMessageW").Call(uintptr(unsafe.Pointer(&msg)))
	}
}

func progressSweep(ms int64) uintptr {
	pos := ms % 1600
	if pos > 800 {
		pos = 1600 - pos
	}
	return uintptr(pos)
}
