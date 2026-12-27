# PANGEA Desktop

[中文说明](README.zh.md)

PANGEA v16 uses DSH 0.3.0-rc.5 and the independent dsh-pangea-acp plugin. The workbench brings analysis, discussion, assets, fault injection, device verification and environment management together. DSH manages sessions, workspaces, MCP and Skills. External agents use their own accounts and models.

## Windows x64

Extract the complete PANGEA folder. Start PANGEA.exe. The launcher creates a fresh profile under %LOCALAPPDATA%\PANGEA-v16\instances\workbench and reuses that profile on subsequent launches. It does not import earlier profiles or credentials. Eligible interrupted runs resume with their original session bindings. Explicit stops stay stopped.

PANGEA-Check.exe uses a separate test instance. This isolated build is unsigned. See the [Windows notes](rc4/windows/README.md).

## Development

The [build guide](rc4/README.md) covers the isolated macOS workspace and the commands to build and test the application. The repository root contains build tooling. The native runtime is pinned by the [host manifest](rc4/native/package.json) and lockfile. The rc4 source directory name is retained for existing scripts. The [component manifest](rc4/components.json) records the actual DSH version and input hashes.

The source-first workflow freezes each run's settings, selected assets, instructions and component versions. Deep analysis can opt into independent review and comparison. Completion alone does not imply a passing review.

The [Windows workflow](.github/workflows/release.yml) builds and checks a fresh installation on every langgraph push. Only a manual release run on that branch signs the manifest and publishes the accepted ZIP.
