package main

import (
	"os"
	"regexp"
	"strings"
)

// This is a private input to the host's project Git adapter, not a replacement
// process environment. In particular, don't forward repository selectors,
// inline Git configuration, credentials, or the app's other process settings.
func projectGitProfile(exe string) map[string]string {
	profile := map[string]string{"PANGEA_GIT_ASKPASS": exe}
	for _, key := range []string{
		"USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PATH", "XDG_CONFIG_HOME",
		"USERNAME", "USERDOMAIN", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "PROGRAMW6432", "SYSTEMDRIVE",
		"SSH_AUTH_SOCK", "SSH_AGENT_PID", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE", "DISPLAY",
		"GIT_SSH", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT", "GIT_ASKPASS",
		"GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
		"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
		"GIT_SSL_CAINFO", "GIT_SSL_CAPATH", "SSL_CERT_FILE", "SSL_CERT_DIR",
	} {
		if value, ok := os.LookupEnv(key); ok {
			profile[key] = value
		}
	}
	return profile
}

// SSH_ASKPASS_PROMPT may be absent for OpenSSH's host-key check. Match the
// first-contact question itself, never a password request or a changed key.
var fingerprint = regexp.MustCompile(`^[A-Za-z0-9@+._-]+ key fingerprint is (SHA256:[A-Za-z0-9+/]{43}=?|MD5:([0-9a-fA-F]{2}:){15}[0-9a-fA-F]{2})\.$`)

func firstHostPrompt(prompt string) bool {
	lines := strings.Split(strings.ReplaceAll(strings.TrimSpace(prompt), "\r\n", "\n"), "\n")
	if len(lines) < 3 || !strings.HasPrefix(lines[0], "The authenticity of host '") ||
		!strings.HasSuffix(lines[0], "' can't be established.") || !fingerprint.MatchString(lines[1]) ||
		strings.Contains(prompt, "REMOTE HOST IDENTIFICATION HAS CHANGED") {
		return false
	}
	switch lines[len(lines)-1] {
	case "Are you sure you want to continue connecting (yes/no/[fingerprint])?",
		"Are you sure you want to continue connecting (yes/no)?":
		return true
	}
	return false
}

// API authentication is independent of SSH and Git credential helpers.
func codeHubProfile() map[string]string {
	profile := map[string]string{}
	for _, key := range []string{"PANGEA_CODEHUB_TOKEN", "PANGEA_CODEHUB_API_URL"} {
		if value := strings.TrimSpace(os.Getenv(key)); value != "" {
			profile[key] = value
		}
	}
	return profile
}
