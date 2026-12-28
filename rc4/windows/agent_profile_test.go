package main

import "testing"

func TestAgentProfile(t *testing.T) {
	user := map[string]string{
		"HOME": "D:\\用户 目录", "USERPROFILE": "C:\\Users\\用户", "APPDATA": "D:\\Roaming", "LOCALAPPDATA": "D:\\Local",
		"PATH": "D:\\工具 目录;C:\\Windows", "XDG_CONFIG_HOME": "D:\\配置", "XDG_DATA_HOME": "D:\\数据", "XDG_STATE_HOME": "D:\\状态",
		"CODEX_HOME": "D:\\codex", "HTTPS_PROXY": "https://proxy", "NODE_EXTRA_CA_CERTS": "D:\\certs\\ca.pem",
		"NGA_HOME": "D:\\nga", "CODEAGENT_CONFIG_DIR": "D:\\codeagent", "CODEAGENT3_WINDOWS_SHELL_TYPE": "powershell",
		"CODEAGENT3_HOME": "D:\\codeagent3", "OPENCODE_CONFIG": "D:\\opencode.json", "OPENCODE_DATA_DIR": "D:\\opencode",
	}
	for k, v := range user {
		t.Setenv(k, v)
	}
	excluded := []string{
		"GIT_SSH", "GIT_CONFIG_GLOBAL", "SSH_AUTH_SOCK", "PANGEA_GIT_ASKPASS", "SSH_ASKPASS",
		"PANGEA_BOOT_TOKEN", "PANGEA_ACP_RUNTIME_CONFIG", "DSH_HOME", "PANGEA_WORKSPACE_ROOT", "PANGEA_WORKER_SCRATCH",
		"TEMP", "TMP", "TMPDIR", "PWD", "NODE_OPTIONS", "ComSpec", "OPENCODE_CONFIG_CONTENT", "OPENCODE_PERMISSION",
		"OPENCODE_SERVER_PASSWORD", "NGA_API_KEY", "CODEAGENT_TOKEN", "OPENAI_API_KEY",
	}
	for _, key := range excluded {
		t.Setenv(key, "excluded")
	}
	t.Setenv("OPENCODE_HOME", "")
	got := agentProfile()
	for key, want := range user {
		if got[key] != want {
			t.Errorf("lost agent setting %s", key)
		}
	}
	for _, key := range append(excluded, "OPENCODE_HOME") {
		if _, present := got[key]; present {
			t.Errorf("unexpected agent setting %s", key)
		}
	}
}
