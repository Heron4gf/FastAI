# Changelog

## [1.0.0] - 2026-12-19

First public release. The app was previously developed privately as "LocalAI".

### Added
- Installers for Windows x64 and ARM64.
- New name and icon: FastAI.
- Skills gallery with the 10 most installed skills from Vercel's skills page, added from their own repositories.
- Built-in Files connector (Documents, Desktop, Downloads) when Node.js is installed.
- "Coming soon" connectors: Google Drive, Gmail, Google Calendar, Outlook, OneDrive, Notion, Slack, Dropbox.
- Slide decks from chat.

### Changed
- Date, time and local weather are part of the system prompt; the `get_time` and `get_weather` tools are gone.
- The assistant points coding work to Claude Code or Codex, and says when it isn't the right tool.
- The data folder is now `%LOCALAPPDATA%\FastAI`. An existing `%LOCALAPPDATA%\LocalAI` folder is moved there on first start.
