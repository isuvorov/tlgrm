# [0.7.0](https://github.com/isuvorov/tlgrm/compare/v0.6.0...v0.7.0) (2026-12-29)


### Features

* **owner:** show the text of rich messages, and move to mcp-telegram 1.59 on teleproto ([04c66b7](https://github.com/isuvorov/tlgrm/commit/04c66b75e3d83396963a8cc33e85e2183cc63f6e))

# [0.6.0](https://github.com/isuvorov/tlgrm/compare/v0.5.2...v0.6.0) (2026-12-24)


### Features

* **media:** hear and see a message in one call, and digest chosen chats as media arrives ([c4f0eca](https://github.com/isuvorov/tlgrm/commit/c4f0ecab03260100723a811609674912213e0b30))

## [0.5.2](https://github.com/isuvorov/tlgrm/compare/v0.5.1...v0.5.2) (2026-12-14)


### Bug Fixes

* **owner:** keep a non-socket file unknown on linux, and run the owner unpatched when its client is missing ([2ee5c77](https://github.com/isuvorov/tlgrm/commit/2ee5c779558d9fb4a0471f0774313f7dde1a462b))
* **replies:** answer get-replies on a message that is itself a reply instead of failing ([33cf616](https://github.com/isuvorov/tlgrm/commit/33cf616c8192eeb02ffea0974aecaae4f62c1073))

## [0.5.1](https://github.com/isuvorov/tlgrm/compare/v0.5.0...v0.5.1) (2026-12-11)


### Bug Fixes

* **release:** publish the chat export that 0.5.0 left out of npm ([0587c23](https://github.com/isuvorov/tlgrm/commit/0587c23830ca9683cf450375b4f9d7ac6e14c94d))

# [0.5.0](https://github.com/isuvorov/tlgrm/compare/v0.4.0...v0.5.0) (2026-12-11)


### Features

* **export:** download a chat history with one command or MCP tool ([40d4ee7](https://github.com/isuvorov/tlgrm/commit/40d4ee7fde6da675181cd426a395f07b366139fe))

# [0.4.0](https://github.com/isuvorov/tlgrm/compare/v0.3.0...v0.4.0) (2026-12-09)


### Features

* **files:** run transfers as jobs in the owner, past the 28-second call limit ([b52f26e](https://github.com/isuvorov/tlgrm/commit/b52f26ea79c90396c39abbb8ced5eb07c9b34901))

# [0.3.0](https://github.com/isuvorov/tlgrm/compare/v0.2.0...v0.3.0) (2026-12-09)


### Features

* **mcp:** move files over HTTP through one-time links instead of server paths ([458fe9e](https://github.com/isuvorov/tlgrm/commit/458fe9e06a5f5d56826b455cf11cc709cc2c02d7))

# [0.2.0](https://github.com/isuvorov/tlgrm/compare/v0.1.0...v0.2.0) (2026-12-09)


### Features

* **mcp:** add telegram-transcribe-media, turning voices, video notes and videos into cached text with brfly on the owner's host ([85eabbf](https://github.com/isuvorov/tlgrm/commit/85eabbf010b6edc49683c8ca11dba3e3dfede286))
* **mcp:** label round video messages [video_note] instead of [video] through a preload in every owner ([4dc30b4](https://github.com/isuvorov/tlgrm/commit/4dc30b43b3be19865aca7c2c5eb70874d57ed5b0))

# [0.1.0](https://github.com/isuvorov/tlgrm/compare/v0.0.2...v0.1.0) (2026-10-07)


### Features

* add the pixel paper-plane logo, and use it as the app bundle icon and the web favicon ([b8e9384](https://github.com/isuvorov/tlgrm/commit/b8e9384b745333b46d51c6ba83757d19463894ad))
* **daemon:** run the server as a launchd LaunchAgent with tlgrm daemon, add config save, and print yargs-style help ([046c07e](https://github.com/isuvorov/tlgrm/commit/046c07e15d8403735ac37428dd19836cf1c1037c))

## [0.0.2](https://github.com/isuvorov/tlgrm/compare/v0.0.1...v0.0.2) (2026-10-06)


### Bug Fixes

* publish tlgrm to npm as a tsdown build in lib/, and find the supervised package when npm hoists it ([10ef972](https://github.com/isuvorov/tlgrm/commit/10ef9723d3c441cbfb0d292fce31fd38b1e8bb0a))
