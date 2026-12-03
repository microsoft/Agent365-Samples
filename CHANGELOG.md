# Changelog

All notable changes to the Microsoft Agent 365 sample agents, scenarios, and prompts in this repository are documented in this file.

The samples aren't versioned or released as packages, so changes are grouped by month rather than by version. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). For changes to the SDK packages that the samples use, see the release notes in the [Microsoft Agent 365 SDK repositories](README.md#microsoft-agent-365-sdk).

## [Unreleased]

### Fixed

- The LangChain sample, its `quickstart-before` project, and the Vercel sample now declare TypeScript 5 for their `ts-node` dev commands. Without a declared compiler, a fresh install could select TypeScript 7 and crash in `ts-node` before running any sample code.
- The LangChain README documents credential setup before the first run; the startup diagnostic identifies the required settings without asking users to replace an existing `.env`. The sample template documents the Agent 365 exporter switch.
- Updated Node.js runtime prerequisites, including the supported patch versions for samples using `@microsoft/opentelemetry` 1.6.0.
- Kept the .NET 8 Semantic Kernel starter on Agent 365 SDK 2.0.0 rather than floating to packages with a different target framework. The autonomous sample guides and README template install the stable CLI by default.
- Corrected the Agent 365 CLI install command in the chief-of-staff scenario. The CLI is a .NET tool, not an npm package.
- Fixed broken `SECURITY.md`, `LICENSE.md`, and design-document links in sample README files.

### Changed

- Sample README files that still use the deprecated Agent 365 observability packages now say so and point to the [Microsoft OpenTelemetry distro](https://learn.microsoft.com/microsoft-agent-365/developer/microsoft-opentelemetry). These packages are retired in Agent 365 SDK v3.
- The root README summarizes which samples use the Microsoft OpenTelemetry distro and the minimum runtime for each language.
- Sample README files link to [SUPPORT.md](SUPPORT.md).
- The .NET Semantic Kernel sample's design document lists `Microsoft.OpenTelemetry` instead of the deprecated observability packages.
- Replaced the previous contents of this changelog, which described an unrelated SDK.

## 2026-12

### Added

- W365 computer use sample: pool targeting and MCP protocol selection ([#358](https://github.com/microsoft/Agent365-Samples/pull/358)).

## 2026-11

### Added

- Career coach scenario: an autopilot agent built with the Agent 365 Node.js SDK ([#338](https://github.com/microsoft/Agent365-Samples/pull/338)).
- Chief of staff scenario: an autopilot agent built with the Agent 365 Node.js SDK ([#333](https://github.com/microsoft/Agent365-Samples/pull/333)).
- W365 computer use sample: chat-selected W365 sessions and hosted human sign-in ([#356](https://github.com/microsoft/Agent365-Samples/pull/356)).
- [SUPPORT.md](SUPPORT.md) ([#359](https://github.com/microsoft/Agent365-Samples/pull/359)).

### Changed

- Updated integration links to the Microsoft OpenTelemetry instrumentation documentation ([#354](https://github.com/microsoft/Agent365-Samples/pull/354)).
- Updated the trademark notice ([#349](https://github.com/microsoft/Agent365-Samples/pull/349)).

## 2026-10

### Changed

- Updated Agent 365 SDK references to 2.0.0 ([#350](https://github.com/microsoft/Agent365-Samples/pull/350)).
- Sample README files link to the specific packages each sample uses instead of the SDK repositories ([#347](https://github.com/microsoft/Agent365-Samples/pull/347)).
- Added metadata to sample README files for the Microsoft Learn samples browser ([#345](https://github.com/microsoft/Agent365-Samples/pull/345), [#346](https://github.com/microsoft/Agent365-Samples/pull/346), [#348](https://github.com/microsoft/Agent365-Samples/pull/348)).
- Samples configured for Agent 365 export use the service-to-service (S2S) `/otlp` route with a dedicated app-only token provider. See [Agent 365 observability S2S export](docs/observability-s2s.md) ([#339](https://github.com/microsoft/Agent365-Samples/pull/339)).

### Security

- Updated vulnerable npm dependencies in Node.js samples ([#355](https://github.com/microsoft/Agent365-Samples/pull/355)).
- Email notification handlers treat email content as untrusted input ([#344](https://github.com/microsoft/Agent365-Samples/pull/344)).
- GitHub Actions are pinned to full-length commit SHAs ([#342](https://github.com/microsoft/Agent365-Samples/pull/342)).

## 2026-07 to 2026-08

### Added

- The Salesforce sample moved to `agent-platforms/salesforce` ([#331](https://github.com/microsoft/Agent365-Samples/pull/331)) and surfaced Agentforce agent activity in the Microsoft 365 admin center ([#328](https://github.com/microsoft/Agent365-Samples/pull/328)).
- W365 computer use sample: screenshare ([#329](https://github.com/microsoft/Agent365-Samples/pull/329)), observability instrumentation ([#332](https://github.com/microsoft/Agent365-Samples/pull/332)), and authentication documentation ([#335](https://github.com/microsoft/Agent365-Samples/pull/335)).

### Changed

- Updated the .NET Microsoft OpenTelemetry distro version ([#296](https://github.com/microsoft/Agent365-Samples/pull/296)).

## 2026-06

### Added

- Salesforce Apex native Agent 365 observability sample ([#327](https://github.com/microsoft/Agent365-Samples/pull/327)).
- W365 computer use sample agent (.NET) ([#305](https://github.com/microsoft/Agent365-Samples/pull/305)), with W365 tools exposed to the model and session-expiry recovery ([#325](https://github.com/microsoft/Agent365-Samples/pull/325)).
- Launch profiles for the .NET Agent Framework sample, with Agents Playground mode as the default ([#320](https://github.com/microsoft/Agent365-Samples/pull/320)).

### Fixed

- Handled the Azure OpenAI v1 response endpoint change ([#324](https://github.com/microsoft/Agent365-Samples/pull/324)).

## 2026-05

### Changed

- Node.js LangChain and Claude samples moved to the GA Agent 365 packages and the `@microsoft/opentelemetry` distro ([#309](https://github.com/microsoft/Agent365-Samples/pull/309), [#301](https://github.com/microsoft/Agent365-Samples/pull/301)).
- .NET Agent Framework sample moved to the GA Agent 365 packages with observability instrumentation ([#297](https://github.com/microsoft/Agent365-Samples/pull/297), [#308](https://github.com/microsoft/Agent365-Samples/pull/308)).
- Upgraded the .NET Agent Framework and Semantic Kernel dependencies ([#306](https://github.com/microsoft/Agent365-Samples/pull/306)).
- Autonomous samples export observability data through the S2S route ([#292](https://github.com/microsoft/Agent365-Samples/pull/292)).

### Added

- A `generate-readme` skill for sample README files ([#299](https://github.com/microsoft/Agent365-Samples/pull/299)).

## 2026-04

### Added

- Autonomous sample agents for .NET, Node.js, and Python ([#287](https://github.com/microsoft/Agent365-Samples/pull/287)).
- Python observability samples that add Agent 365 to an existing OpenTelemetry setup: Azure Monitor, LangGraph, and manual OTLP instrumentation ([#288](https://github.com/microsoft/Agent365-Samples/pull/288)).
- The Node.js Claude and LangChain samples and the Python Agent Framework and OpenAI samples can run in the Microsoft 365 Agents Toolkit Agents Playground ([#236](https://github.com/microsoft/Agent365-Samples/pull/236)).

### Changed

- The Node.js LangChain sample and the Python and .NET Agent Framework samples adopted the Microsoft OpenTelemetry distro ([#282](https://github.com/microsoft/Agent365-Samples/pull/282), [#283](https://github.com/microsoft/Agent365-Samples/pull/283), [#284](https://github.com/microsoft/Agent365-Samples/pull/284)).
- Updated the Python Claude sample ([#275](https://github.com/microsoft/Agent365-Samples/pull/275)) and tooling manifests ([#260](https://github.com/microsoft/Agent365-Samples/pull/260)).

### Fixed

- Python Google ADK sample issues in Agents Playground and production ([#263](https://github.com/microsoft/Agent365-Samples/pull/263)).

## 2026-01 to 2026-03

### Added

- Node.js Copilot Studio sample agent ([#178](https://github.com/microsoft/Agent365-Samples/pull/178)).
- Python Claude Agent SDK sample agent ([#20](https://github.com/microsoft/Agent365-Samples/pull/20)).
- Agent install and uninstall (`InstallationUpdate`) handling across samples ([#240](https://github.com/microsoft/Agent365-Samples/pull/240)).
- .NET Agent Framework sample: multiple-messages pattern ([#246](https://github.com/microsoft/Agent365-Samples/pull/246)) and user identity pattern ([#233](https://github.com/microsoft/Agent365-Samples/pull/233)).
- MCP tooling and observability in the Python CrewAI and Claude samples ([#201](https://github.com/microsoft/Agent365-Samples/pull/201), [#200](https://github.com/microsoft/Agent365-Samples/pull/200), [#220](https://github.com/microsoft/Agent365-Samples/pull/220)).
- End-to-end integration tests ([#189](https://github.com/microsoft/Agent365-Samples/pull/189)), design documents ([#180](https://github.com/microsoft/Agent365-Samples/pull/180)), and security workflows: pre-commit hooks, dependency review, and CodeQL ([#219](https://github.com/microsoft/Agent365-Samples/pull/219)).

### Fixed

- CrewAI sample dependency installation on Windows ([#249](https://github.com/microsoft/Agent365-Samples/pull/249)).
- Python Agent Framework sample health endpoint no longer requires authentication ([#222](https://github.com/microsoft/Agent365-Samples/pull/222)).
- Node.js LangChain sample: observability values come from the turn context instead of hard-coded values ([#185](https://github.com/microsoft/Agent365-Samples/pull/185)).

## 2025-11 to 2025-12

### Added

- Initial sample agents:
  - .NET: Semantic Kernel ([#3](https://github.com/microsoft/Agent365-Samples/pull/3)) and Agent Framework ([#85](https://github.com/microsoft/Agent365-Samples/pull/85)).
  - Node.js: LangChain ([#7](https://github.com/microsoft/Agent365-Samples/pull/7)), Claude ([#6](https://github.com/microsoft/Agent365-Samples/pull/6)), OpenAI ([#28](https://github.com/microsoft/Agent365-Samples/pull/28)), Devin ([#22](https://github.com/microsoft/Agent365-Samples/pull/22)), Perplexity ([#18](https://github.com/microsoft/Agent365-Samples/pull/18)), Vercel AI SDK ([#23](https://github.com/microsoft/Agent365-Samples/pull/23)), and n8n ([#24](https://github.com/microsoft/Agent365-Samples/pull/24)).
  - Python: OpenAI ([#5](https://github.com/microsoft/Agent365-Samples/pull/5)), Agent Framework ([#9](https://github.com/microsoft/Agent365-Samples/pull/9)), Google ADK ([#70](https://github.com/microsoft/Agent365-Samples/pull/70)), and CrewAI ([#77](https://github.com/microsoft/Agent365-Samples/pull/77)).
- Starting-point projects for the Node.js LangChain and Claude quickstarts ([#25](https://github.com/microsoft/Agent365-Samples/pull/25), [#42](https://github.com/microsoft/Agent365-Samples/pull/42)).
- Cursor IDE prompt guide ([#29](https://github.com/microsoft/Agent365-Samples/pull/29)).
- Email notification replies use `EmailResponse` activities ([#109](https://github.com/microsoft/Agent365-Samples/pull/109)).
- Prompt injection defenses in agent system prompts ([#40](https://github.com/microsoft/Agent365-Samples/pull/40)).
