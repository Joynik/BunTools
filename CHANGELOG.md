# Changelog

## Unreleased

## 0.3.1 — 2026-12-25

### Fixed

- Stop workspace writes for unsaved files opened through aliases and changed Bun configurations.
- Keep workspace commands running when VS Code repeats a notification for the same Bun settings.
- Check fix reports before writing and report progress when workspace operations stop.
- Respect repository exclusions in the editor and disabled lint commands in each workspace.
- Restore Quick Fix for manual diagnostics and run automatic on-save lint only after saving.
- Limit save delays and show lint status only for supported languages.
- Reduce memory use during workspace lint and reuse native checks for unchanged editor files.

## 0.3.0 — 2026-12-21

### Changed

- Raise the minimum supported VS Code version to 1.150.0.

### Fixed

- Respect lint exclusions when opening a workspace through a directory alias.
- Skip ignored files without reporting invalid diagnostics or applying editor fixes.
- Preserve newer editor diagnostics when a workspace lint or fix finishes.
- Keep workspace formatting and fixes inside the selected root and respect nested Bun settings.
- Preserve unresolved diagnostics after workspace fixes and when opening files in manual lint mode.
- Show Runtime Info at every log level.
- Avoid repeated configuration lookups and redundant lint refreshes.

### Security

- Limit VSIX contents to the extension bundle, icon and public metadata to exclude local files.

## 0.2.3 — 2026-11-09

### Fixed

- Limit local configuration diagnostic resets to the affected workspace root and explain closed-file
  rechecks.
- Explain skipped HTML templates in debug output and documentation.
- Explain how to restart runtime discovery after installing Bun.

### Security

- Isolate TOML parsing from preload scripts in the temporary directory.

## 0.2.2 — 2026-11-08

- Add section-aware global Bun configuration with per-file and multi-root resolution.
- Report selected formatter and linter configuration in Runtime Info.
- Add automatic release versioning and Marketplace packaging metadata.

## 0.1.0 — 2026-11-07

- Native Bun formatting, diagnostics, safe fixes and workspace commands.
- Automatic runtime discovery, cancellation and multi-root support.
- User settings formatting, language status and extension icon.
