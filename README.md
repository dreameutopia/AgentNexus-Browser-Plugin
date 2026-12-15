<p align="center">
  <img src="public/logo.png" alt="AgentNexus Browse Helper" width="128" height="128">
</p>

<h1 align="center">AgentNexus Browse Helper</h1>

<p align="center">
  <strong>🤖 A powerful, extensible browser automation plugin that exposes browser capabilities to AI agents</strong>
</p>

<p align="center">
  <a href="./README_zh_CN.md">简体中文</a> | English
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.0.1-blue.svg" alt="Version">
  <img src="https://img.shields.io/badge/license-AGPL--3.0-green.svg" alt="License">
  <img src="https://img.shields.io/badge/Chrome-114%2B-brightgreen.svg" alt="Chrome">
  <img src="https://img.shields.io/badge/WXT-MV3-orange.svg" alt="WXT">
</p>

---

## ✨ Overview

**AgentNexus Browse Helper** is a WXT / MV3-based Chrome extension that transforms your browser into a programmable automation platform for AI agents. It provides a rich set of tools following the OpenAI function-calling standard, enabling LLM-powered agents to interact with web pages, search content, capture resources, and perform complex automation workflows.

The plugin can be used in two ways:

1. **With the [AgentNexus](https://github.com/dreameutopia/AgentNexus) main program** (recommended): scheduled by the main program over a WebSocket automation channel, ideal for complex multi-step workflows.
2. **Standalone**: configure your own model API (OpenAI / Claude / Gemini / Ollama, etc.) in the side panel chat mode, and chat with full tool access without the main program.

Its aim is narrow and practical: **take over the work that is repetitive and time-consuming in production, so people stop spending their hours on it** — see [Design Philosophy](#-design-philosophy) below.

## 🧭 Design Philosophy

### Deliberately simple, not feature-maximal
This plugin intentionally **does not chase complicated design**. There is no attempt to build a general-purpose workflow engine, a plugin marketplace platform, or a sprawling orchestration layer inside the extension. Every capability here earns its place by being something a browser extension can do *well* — read the page, act on the page, capture the page, and hand control back.

Complexity lives where it belongs: in the **AgentNexus application**, which is about to be released. This plugin is designed to serve as **the primary channel through which that application drives the browser** — it exposes a stable, well-defined tool surface that the application schedules over the WebSocket automation channel. Keeping the extension thin and predictable is what makes it a dependable dependency for that app.

### Complete duties on the smallest runtime
Our design philosophy is to **take on the full set of an in-browser AI assistant's responsibilities on the smallest possible runtime, at the lowest possible cost**. The plugin ships a complete code execution environment, reusable operating experience, and dual-track text-and-vision operation — serving AI agent automation on one side, and the user's everyday browsing on the other. You will see more of this over time: it is both a robust, well-rounded foundation, and one that always welcomes third-party developers to build their own frameworks on the support already in place.

This plugin is also **the first release of the AgentNexus series** — feedback and ideas from every user and developer are warmly welcomed.

### Built for the repetitive, time-consuming parts of real work
The direction of travel for this project is **not** "more tools for their own sake". It is to complete the tasks that are genuinely **repetitive and time-consuming in production**, so that human operators stop spending their working hours on them.

Concretely, the plugin aims at work of this shape:

| Real-world pain | What the plugin does |
|---|---|
| Copying data between dozens of pages or systems | Data collection, table extraction, XLSX read/write |
| Re-checking the same information across many sources | Multi-source search, cross-validation research flows |
| Repeating a fixed sequence of form fills, clicks, submissions | Scheduled, replayable tool workflows |
| Turning raw research into a deliverable | Research report skills, notes, mindmaps, chart rendering |
| Hunting for that one asset or subtitle buried in a page | Resource sniffing, downloads, subtitle fetching |

Every hour of manual operation removed is the point. Features that do not move that number are deliberately kept out of scope.

## 🔥 Core Features

### 🧰 Rich Tool System
**17 categories with 70+ built-in tools** at multiple abstraction levels: tab / window / navigation management, page clicking, filling and scrolling, screenshots (viewport, full page, element), network capture (CDP debugger), page source / content extraction, page cleaning (ad & tracker removal), resource sniffing and downloading, integrated search, history & bookmark management, text compression, XLSX read/write, Excalidraw canvas drawing, code execution, and more. Site-specific capabilities such as Bilibili search and subtitles ship as official plugins.

### 🔌 Multi-Protocol Model Access
Native streaming adapters for **OpenAI, OpenAI Responses, Claude, Gemini, and Ollama**, unified into a single internal message stream; backed by SSE protocol contract tests (`tests/protocol-contract`) to keep protocol parsing accurate across vendors.

### 🧠 Context & Conversation Engine
A custom context engine (context metering, transcript engine, context-window guard) automatically trims and compresses history, while the chat database persists conversations — long sessions stay within limits and remain resumable.

### 🤖 Agent System
6 preset agents: Deep Search, General Text Assistant, Vision Assistant, General Vision Assistant, Data Collection Assistant, and Mindmap Assistant. Their names, descriptions, categories and tags follow the interface language. The Bilibili Search Assistant is now delivered by the official Bilibili plugin. Custom agents (model, prompt, toolset, skill mounting) can be created in the management hub.

### 📚 Skill System
Skill loading and resource reading tools, with built-in web research report, XLSX creator and skill authoring guides (the Bilibili video summary skill now ships with the official Bilibili plugin); skills support import/export and availability management (see "Skill Design" below for the design rationale).

### 🗂️ Management Hub
A dedicated management page for agents, skills, and configuration backup / restore.

### 📝 Built-in Notes
A Tiptap-based rich-text notes app; agents can create, read, update, append to, and delete notes directly via note tools.

### 👁️ Vision & Voice
Image attachments for vision models, local OCR via Tesseract.js, and OpenAI-compatible speech recognition (SiliconFlow / OpenAI / Groq / custom endpoints).

### 🖼️ Rich Message Rendering
Markdown rendering with Mermaid diagrams, KaTeX formulas, PlantUML, syntax highlighting, and one-click code copy.

### 📊 Usage Metrics
Token usage and request counts tracked per provider / model — real AI requests such as speech recognition are included.

### 🌐 Bilingual UI
Interface available in Simplified Chinese and English, switchable in one click and persisted globally.

### 🛡️ Safety Guards
Restricted-URL protection, a guard confirmation bar for dangerous actions, and declarative net request rules.

### Session workspace and file delivery

All deliverables generated or acquired by tools (Excel, Mermaid PNGs, downloaded resources, and Python outputs) are saved to the current chat workspace under `outputs/`. Workspaces are created on demand, independently of Python installation; original attachments live in `inputs/`. Tools return a `<workspace-file path="outputs/report.csv" />` marker for the assistant to include in its reply as a clickable download card. New files receive unique names on collision. This is the only artifact card protocol.

## 🧭 Skill Design

### Positioning
Skills combine reusable workflows in `SKILL.md` with optional scripts, templates, fonts, datasets, and other assets. The browser runtime supports compatible Python scripts through Pyodide and exposes the resulting files through the chat workspace.

### What Belongs in a Skill
- **Workflow experience**: a complete methodology, e.g. the web research report flow of "decompose → multi-source search → cross-validate → log progress → summarize";
- **Scenario-specific solutions**: tool orchestration and parameter know-how for a specific task, such as the field conventions for creating an XLSX spreadsheet;
- **Site-specific guides**: an operating manual for a particular website, e.g. a video-site summarization workflow — page-pattern recognition, prerequisites (logged-in state), when to call dedicated tools, and fallback strategies.

### Skill Format
One skill = one `SKILL.md` (YAML frontmatter + Markdown body) + optional resource files (e.g. `references/*.md`). Key frontmatter fields:

| Field | Description |
|---|---|
| `name` | Skill name (lowercase letters / digits / hyphens). Duplicates are allowed — uniqueness is carried by the identifier below |
| `description` | What it does + when to use it — the model matches tasks against this, users enable by it |
| `allowed-tools` | Pre-authorized tool IDs (space-separated), callable directly once the skill is activated |
| `compatibility` | Environment requirements (optional), e.g. "requires a logged-in site session" |

### Progressive Disclosure (context-friendly)
1. **Discover**: the system prompt carries a persistent `<available-skills>` list — skill id + one-line description per entry;
2. **Activate**. Skills pre-selected with `/` are loaded when the message is sent. The agent can also call `skill_tool` with `action: "load"` to read instructions for a discovered skill.
3. **Read resources**. Use `skill_tool` with `action: "read"` to read a text resource by exact skill-relative path.

### Running Python scripts

Every chat receives `skill_tool` with `load`, `read`, `copy`, `create`, `edit`, and `delete`. Copying resources requires no Python runtime. Pass a decimal `skill_id` and exact `paths` (or `["."]` for the whole Skill). Files keep their bytes and relative layout. Existing files are preserved; collisions go under `<skill_id>/` and then numbered copy directories. Always use returned paths. Install Python only when Python execution is needed.

Write scripts into the chat workspace with `file_util(action="create", path="scripts/report.py", content=...)` and execute them with `python_run(action="run", path=...)` (the path must be an existing workspace-relative `.py`); `python_run` only runs scripts — all file operations live in `file_util`: `action="edit"` (full rewrite, or a unique `find`/`replace`), `action="delete"` to remove files, `action="read"` to page through workspace text files, and `action="list"` to inventory a workspace directory. All paths are relative to the workspace root — absolute paths, drive letters and `..` are rejected. Skill scripts copied above run the same way from their copied root. `AGENTNEXUS_WORKSPACE` points to the chat workspace, where user files are under `inputs/` and deliverables belong under `outputs/`. Use `argv`, `stdin`, and `env` for arguments, input, and non-secret configuration. For package entry points, pass the dotted `module` alongside its file path. Link a saved output with `<workspace-file path="outputs/report.csv" />`.

Dependencies come from three channels: `requirements.txt`, PEP 723 metadata and `pyproject.toml` next to the script are discovered automatically; packages inside the official catalog (numpy, pandas, …) load on import; a pure-Python package outside the catalog must be declared explicitly with `requirements=["pkg"]` **and** `dependencyMode="pypi"` — both are required together, and `requirements` alone always fails in the default catalog mode. That mode asks the user for approval and only supports pure-Python wheels; packages with C extensions must come from the catalog or from a compatible local `.whl` (the `wheels` parameter).

Set `preflight: true` to inspect static imports, PEP 723 metadata, `requirements.txt` or static `pyproject.toml` metadata, and environment references. The default resolver uses the Pyodide catalog and explicitly supplied local wheels. Public PyPI wheel resolution requires approval in chat. Scripts that need Bash, subprocesses, native programs, or packages with no compatible wheel need an equivalent Python implementation or another available tool.

### Getting Started
Built-ins have protected IDs 1–1000, maintained in a static map; IDs 4 and 5 are the global `skill-create` and `skill-edit` guides. All custom, imported and locally managed plugin Skills receive unique numeric IDs from 1001. Creating or changing Skills requires the user’s explicit request and loading the matching guide first. Deleting an existing Skill requires a second interactive confirmation. Plugin Skill updates are reviewed and approved separately in Plugin Management. See [Skill lifecycle](docs/skill-lifecycle.md).

## 📦 Implementation Stage

### ✅ Implemented
- Complete toolset (17 categories, 70+ tools) with 8 preset agents
- WebSocket communication and tool scheduling with the AgentNexus main program
- Official API access for OpenAI / OpenAI Responses / Claude / Gemini / Ollama (with contract tests)
- Standalone usage: agent engine, context engine, and conversation persistence
- Skill system (loading / import-export / availability management) and management hub
- Built-in notes, speech recognition, usage metrics, and bilingual UI

### 🔄 TODO
- **Operation recording and remote operation** are planned and currently in the design stage. Implementation is expected to **begin only after the existing feature set has stabilized**, so that the recording / remote-control path is built on a settled foundation rather than on a moving target.
- **The plugin system is being refined** — the packaging, signing, distribution and lifecycle contracts are converging, but the third-party plugin story is not yet finished.
- More scenario-specific tools and skills, prioritised by how much repetitive manual effort they remove in production.

## 🚀 Quick Start

```bash
# Install dependencies
npm install

# Development mode (Chromium)
npm run dev

# Production build
npm run build

# Run tests
npm run test:contract   # SSE protocol contract tests
npm run test:engine     # Config engine tests

# Type checking
npm run compile
```

Build output lands in `.output/chromium-mv3`; load it via "Load unpacked" on `chrome://extensions` with Developer mode enabled.

## ⚙️ Configuration & Packaging

- **CHROME_EXTENSION_KEY (optional)**: create a `.env` file in the project root with `CHROME_EXTENSION_KEY=your-private-key`. Only needed when you want a fixed extension ID or to package with an existing private key; usually unnecessary during development. `wxt.config.ts` checks this value at build time and only writes it into the manifest `key` field when it is non-placeholder and looks valid.

- **version (required, used by the WS connection)**: set the `version` field in `package.json` to a semantic version (e.g. `1.0.0`). At build time `wxt.config.ts` reads it and injects it into the `version` query parameter of the WebSocket connection for backend logging and compatibility checks.

- **BROWSER_UUID (optional, identifies the browser instance to the backend)**: in a normal user browser no configuration is needed — the extension generates a unique `b-<timestamp>-<random>` id on first run and persists it in `chrome.storage.local`, so every browser instance reports a different id to the backend. Only set `BROWSER_UUID` in `.env` for the self-hosted / docker scenario, where the value is injected at build time (as the `browserUuid` query parameter) and must stay stable across rebuilds. To generate a UUID, use PowerShell `[guid]::NewGuid().ToString()` or visit https://www.uuidgenerator.net/.

Quick example:

1. Create `.env` in the project root:

```
CHROME_EXTENSION_KEY=YOUR_PRIVATE_KEY_HERE
# Only needed for a self-hosted / docker backend; leave empty for normal user browsers
BROWSER_UUID=
```

2. Set `version` in `package.json`:

```json
"version": "1.0.0"
```

3. Run locally or package:

```bash
npm run dev
npm run build
```

After building, the WebSocket connection uses the following format:

```
ws://{host}:{port}/api/automation?browserUuid={browserUuid}&version={x.x.x}
```

## 📦 Release

Regular commits only run CI (type check + tests + builds for both browsers) and **never** create a Release.
A Release is produced only when you name a version explicitly:

```bash
# 1. bump the version in package.json and commit
# 2. push a matching tag to trigger the build and publish the Release
git tag v0.1.0
git push origin v0.1.0
```

You can also run the `Release extension` workflow manually with a version, or set `publish` to `false`
to build without releasing. Full details: [docs/release-process.md](./docs/release-process.md).

## 🤝 Contributing

### ✅ Welcome
- Submit additional tool implementations following our guidelines

### ❌ Not Accepted Currently
- System architecture is under refactoring; other contributions are temporarily not accepted

## 📄 License

This project is licensed under the **GNU Affero General Public License v3.0** — see the [LICENSE](./LICENSE) file for details.

### 🏢 Commercial License

If you wish to use this project in proprietary software or commercial products that cannot comply with the AGPL-3.0 license terms, you can obtain a **commercial license**. Please contact us at `13077995107@163.com` for licensing options and pricing.

## 🙏 Acknowledgments

- [mcp-chrome](https://github.com/hangwin/mcp-chrome) — portions of this project reuse its implementation (MIT License, by hangye). Special thanks to the original author for the open-source contribution.

## 📮 Contact & Links

- 🐛 [Issue Tracker](https://github.com/dreameutopia/AgentNexus-Browser-Plugin/issues)
- 💬 [Discussions](https://github.com/dreameutopia/AgentNexus-Browser-Plugin/discussions)

---

<p align="center">
  Made with ❤️ by the <strong>AgentNexus</strong> Team
</p>


### General Vision Assistant GUI automation

Vision Assistant explains the current page and guides the user: bounded visible DOM reads, component scrolling in four directions, original-image crops, and readiness refreshes. The user performs clicks, typing, and submissions. Runtime checks prevent skills and extra tools from granting execution capabilities; arbitrary JavaScript is excluded. See [Vision Assistant design and boundaries](tools/vision/VISION_ASSISTANT.md).

视觉通用助手 使用 0–1000 的视口相对坐标和 CDP 输入，支持点击、拖拽、滚动、输入、悬停、键盘与按需 DOM 打标分析。厂商协议、工具参数、支持范围与迁移说明见 [视觉驱动说明](tools/vision/README.md)。

## Third-party plugin development

See the [plugin developer guide](docs/plugin-developer-guide.zh-CN.md) for package contracts, signing, GitHub distribution and compatibility boundaries. Run `npm run test:plugins` and `npm run test:plugins:ui` to validate lifecycle invariants and UI interactions.

Session JavaScript uses the globally available `js_run`: create `scripts/*.js` first, then run by workspace-relative path with JSON `args` ($args inside the async function body). Text files share the Python editor, including exact/explicit indentation matching, atomic `edits`, and optional SHA-256 conflict checks; `read` pages any workspace text file (2000 chars per page with page counters). Every run/crawl result is persisted as an independent JSON file under the session workspace `results/` directory (up to 10MB each, survives browser restarts) with only the first 2000 chars returned, and data_ref_tool / xlsx_tool consume those files directly. The legacy inline execution tool remains unchanged for backend clients only. Neither script entry point is selectable in agent tool groups.
