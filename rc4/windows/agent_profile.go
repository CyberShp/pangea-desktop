package main

import "os"

// Pass profile locations so each CLI can use its own login and model store.
// The host selects variables for the chosen provider. Keep inline settings,
// credentials, shell hooks, Git/SSH and task directories out of this input.
func agentProfile() map[string]string {
	profile := make(map[string]string)
	for _, key := range []string{
		"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "USERNAME", "USERDOMAIN", "PATH",
		"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
		"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
		"SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
		"NGA_HOME", "NGA_CONFIG", "NGA_CONFIG_DIR", "NGA_CONFIG_PATH",
		"CODEAGENT_HOME", "CODEAGENT_CONFIG", "CODEAGENT_CONFIG_DIR", "CODEAGENT_CONFIG_PATH",
		"CODEAGENT3_HOME", "CODEAGENT3_CONFIG", "CODEAGENT3_CONFIG_DIR", "CODEAGENT3_CONFIG_PATH", "CODEAGENT3_WINDOWS_SHELL_TYPE",
		"OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_DATA_DIR", "OPENCODE_HOME", "CODEX_HOME",
	} {
		if value := os.Getenv(key); value != "" {
			profile[key] = value
		}
	}
	return profile
}
