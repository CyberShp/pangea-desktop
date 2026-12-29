package main

import (
	"strings"
	"testing"
)

func TestProjectGitProfile(t *testing.T) {
	user := map[string]string{
		"HOME": `D:\工具 目录\用户`, "USERPROFILE": `C:\Users\User`, "PATH": `C:\Git\cmd;C:\Windows`,
		"SSH_AUTH_SOCK": `\\.\pipe\openssh-ssh-agent`, "SSH_ASKPASS": "custom.exe",
		"GIT_SSH_COMMAND": "ssh -F config", "GIT_CONFIG_GLOBAL": "", "HTTPS_PROXY": "https://proxy",
		"GIT_SSL_CAINFO": "ca.pem",
	}
	for k, v := range user {
		t.Setenv(k, v)
	}
	ignored := []string{
		"GIT_DIR", "GIT_WORK_TREE", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0",
		"GIT_CONFIG_VALUE_0", "GITHUB_TOKEN", "PANGEA_BOOT_TOKEN", "NODE_OPTIONS", "PANGEA_PROJECT_ASKPASS",
	}
	for _, key := range ignored {
		t.Setenv(key, "excluded")
	}
	t.Setenv("PANGEA_GIT_ASKPASS", "untrusted")
	exe := `D:\应用\PANGEA.exe`
	got := projectGitProfile(exe)
	if got["PANGEA_GIT_ASKPASS"] != exe {
		t.Fatal("askpass path must come from the executable")
	}
	for key, want := range user {
		if value, present := got[key]; !present || value != want {
			t.Errorf("lost project setting %s", key)
		}
	}
	for _, key := range ignored {
		if _, present := got[key]; present {
			t.Errorf("unexpected project setting %s", key)
		}
	}
}

func TestFirstHostPrompt(t *testing.T) {
	first := "The authenticity of host '[git.example]:2222 ([192.0.2.1]:2222)' can't be established.\n"
	key := "ED25519 key fingerprint is SHA256:" + strings.Repeat("A", 43) + ".\n"
	other := "This key is not known by any other names.\n"
	question := "Are you sure you want to continue connecting (yes/no/[fingerprint])? "
	valid := first + key + other + question
	for _, prompt := range []string{valid, strings.ReplaceAll(valid, "\n", "\r\n"),
		first + key + "Are you sure you want to continue connecting (yes/no)? "} {
		if !firstHostPrompt(prompt) {
			t.Error("first-contact question was rejected")
		}
	}
	for _, prompt := range []string{"", "Password: ", "Enter passphrase for key 'id_ed25519': ",
		question, first + question, first + "ED25519 key fingerprint is unknown.\n" + question,
		first + key + "Password: ", "WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\n" + valid,
		first + key + "WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\n" + question} {
		if firstHostPrompt(prompt) {
			t.Error("unexpected askpass prompt was accepted")
		}
	}
}

func TestCodeHubSeparateProfile(t *testing.T) {
	t.Setenv("PANGEA_CODEHUB_TOKEN", "test-mr")
	t.Setenv("PANGEA_CODEHUB_API_URL", "https://code.example/api/v4")
	t.Setenv("SSH_AUTH_SOCK", "socket")
	profile := codeHubProfile()
	if len(profile) != 2 || profile["PANGEA_CODEHUB_TOKEN"] != "test-mr" || profile["PANGEA_CODEHUB_API_URL"] == "" {
		t.Fatal("unexpected CodeHub profile")
	}
	for key := range profile {
		if projectGitProfile("git")[key] != "" || agentProfile()[key] != "" {
			t.Fatal("CodeHub credentials crossed the adapter boundary")
		}
	}
}
