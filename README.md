# PANGEA Desktop

[Developer kit · Chinese](docs/developer-kit/README.md)

[中文说明](README.zh.md)

PANGEA Desktop 5.0.10 uses DSH 0.3.0-rc.5 and the independent dsh-pangea-acp plugin. The workbench brings analysis, discussion, assets, fault injection, device verification and environment management together. DSH manages sessions, workspaces, MCP and Skills. External agents use their own accounts and models.

## Windows x64

Run `PANGEA-Desktop-Setup-5.0.10-x64.exe` to install for the current user, then launch PANGEA Desktop from the desktop or Start menu. Choose separate program and data locations on first install. The data directory defaults to `%LOCALAPPDATA%\PANGEA-Data`. It leaves portable profiles untouched and retains installed data on uninstall.

Use Settings to check the internal HTTPS service or a mounted share, or import a signed Setup.exe. Updates reuse both directories. The launcher keeps the previous version available until the new workbench opens. See the [Windows notes](rc4/windows/README.md).

## Development

The [build guide](rc4/README.md) covers the isolated macOS workspace and the commands to build and test the application. The repository root contains build tooling. The native runtime is pinned by the [host manifest](rc4/native/package.json) and lockfile. The rc4 source directory name is retained for existing scripts. The [component manifest](rc4/components.json) records the actual DSH version and input hashes.

The source-first workflow freezes each run's settings, selected assets, instructions and component versions. Deep analysis can opt into independent review and comparison. Completion alone does not imply a passing review.

The [Windows workflow](.github/workflows/release.yml) builds and checks a fresh installation on every langgraph push. Only a manual release run on that branch signs the manifest and publishes the accepted installer.
