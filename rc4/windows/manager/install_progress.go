package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// This channel lives only in Setup's temporary directory. No display error
// can authorize, fail or cancel an installation, or write to the workbench.
type installReporter func(stage string, done, total int64)

type verifiedBytes struct {
	done, total int64
	report      installReporter
}

func (c *verifiedBytes) Write(b []byte) (int, error) {
	c.done += int64(len(b))
	c.report("verify", c.done, c.total)
	return len(b), nil
}

func newInstallReporter(dir string) installReporter {
	path := filepath.Join(dir, "progress.txt")
	last, percent := "", -1
	return func(stage string, done, total int64) {
		p := -1
		if total > 0 {
			p = int(100 * done / total)
		}
		if last == stage && percent == p {
			return
		}
		// At most one small write per percentage point, even if a slow disk
		// or a locked progress file prevents an update.
		last, percent = stage, p
		_ = os.WriteFile(path, []byte(fmt.Sprintf("%s %d %d\n", stage, done, total)), 0600)
	}
}

// Never render arbitrary text from a temporary file. If a read overlaps
// a write, retain the last complete stage until the next tick.
func progressLabel(line string) (string, int, bool) {
	fields := strings.Fields(line)
	if len(fields) == 0 {
		return "", -1, false
	}
	if fields[0] == "apply" {
		return "正在更新启动器和快捷方式", -1, true
	}
	if len(fields) != 3 {
		return "", -1, false
	}
	done, e1 := strconv.ParseInt(fields[1], 10, 32)
	total, e2 := strconv.ParseInt(fields[2], 10, 32)
	if e1 != nil || e2 != nil || total <= 0 || done < 0 || done > total {
		return "", -1, false
	}
	p := int(done * 100 / total)
	switch fields[0] {
	case "verify":
		return fmt.Sprintf("正在校验安装文件 · %d%%", p), p, true
	case "files":
		return fmt.Sprintf("正在展开文件 · %d%% (%d / %d)", p, done, total), p, true
	}
	return "", -1, false
}
