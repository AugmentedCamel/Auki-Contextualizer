# CLAUDE.md

This file provides guidance to AI coding agents (Claude Code, Cursor, Copilot, etc.) working with this repository.

## Project Overview

**Auki Contextualizer** is a Mentra smart glasses app built on the `@mentra/sdk` framework. It captures photos via hardware button press, takes a voice question from the user, sends both to a cloud VLM (Moondream by default), and stores the image + Q&A as log entries on an Auki Domain (decentralized storage).

## Commands

| Task | Command |
|------|---------|
| Install | `bun install` |
| Build | `bun run build` (runs `tsc`) |
| Dev (hot reload) | `bun run dev` (`bun --hot src/index.ts`) |
| Start (prod) | `bun run start` (`node dist/index.js`) |
| Ngrok tunnel | `bun run ngrok` |
| Lint | `bun run lint` |
| Format | `bun run format` (Prettier) |

**Important**: The Mentra SDK starts on **port 8000** (not the PORT in .env). Point ngrok at 8000.

## Architecture

Entry point: `src/index.ts` -- `ContextualizerApp extends AppServer`.

### User Flow

1. User opens webview on phone -- sees Auki sign-in page
2. Logs in with Auki email/password -- sets domain ID in settings (persisted in localStorage)
3. Presses the Mentra device button -- app captures a photo
4. App says "What would you like to log?" -- waits for voice input (30s timeout, 2s debounce after last word)
5. User speaks a question or remark -- app sends image + text to VLM
6. App stores image + Q&A on Auki Domain -- speaks answer via TTS
7. User browses their last 6 logs in the library webview

### Services (`src/services/`)

- **`AukiAuthService`** -- Auki Network login (email/password), 3-tier JWT token management (session token -> domains-access-token -> domain token), auto-refresh timers, per-user domain ID settings.
- **`DomainStorageService`** -- CRUD for Auki domains. Stores images as `contextualizer-image` and Q&A records as `contextualizer-log`. Uses raw multipart/form-data (manually constructed, no FormData library). Each file gets a unique name with timestamp + random hex to avoid 409 conflicts.
- **`MoondreamService`** -- Sends base64 image + question to Moondream cloud API (`POST /v1/query` with `X-Moondream-Auth` header). This is the service to replace if swapping VLMs.

### Tools (`src/tools/`)

- **`AudioFeedback`** -- Priority-based TTS and SFX queue per user session. High priority interrupts; low priority queues. Handles WebSocket disconnects gracefully.
- **`ErrorFeedback`** -- SSE error broadcast hub (`/errors/stream`). Singleton pattern.

### Frontend (`views/`)

Server-rendered EJS templates with Tailwind CSS (CDN) and glassmorphism design:
- `auki-signin.ejs` -- Login form. After successful login, auto-restores saved domain ID from localStorage.
- `auki-settings.ejs` -- Domain ID input with paste button and link to Auki Console. Persists to localStorage.
- `library.ejs` -- Card grid showing last 6 logs (image + question + answer). Shimmer loading skeleton.
- `logo.svg` -- Auki logo (responsive, scales to container width).

**UI constraint**: The top-right corner of every page must be kept clear (~50px) for the Mentra native app overlay button.

### Express Routes

| Route | Method | Purpose |
|-------|--------|---------|
| `/api/auki/login` | POST | Authenticate with Auki Network |
| `/api/auki/settings` | GET/POST | Get/update domain ID |
| `/api/library` | GET | List recent logs (`?limit=N`, default 6) |
| `/media/:dataId` | GET | Proxy image from domain storage |
| `/audio/stop` | POST | Stop TTS playback |
| `/api/users` | GET | List connected users |
| `/errors/stream` | GET | SSE error feed |
| `/webview` | GET | Main view (signin if unauthenticated, library if authenticated) |
| `/settings` | GET | Settings page |
| `/library` | GET | Library page |

## Environment Variables

See `.env.example`. Required:
- `MENTRAOS_API_KEY` -- From https://console.mentra.glass
- `PACKAGE_NAME` -- Registered app package name (e.g. `com.yourcompany.contextualizer`)
- `MOONDREAM_API_KEY` -- From https://moondream.ai

Optional:
- `AUKI_DEFAULT_DOMAIN_ID` -- Fallback domain ID (users can override via settings UI)
- `MOONDREAM_API_URL` -- Defaults to `https://api.moondream.ai/v1`
- `AUKI_API_BASE_URL` -- Defaults to `https://api.auki.network`
- `AUKI_DDS_BASE_URL` -- Defaults to `https://dds.auki.network`

## Key Patterns

- All per-user state is stored in `Map<string, T>` keyed by `userId`, cleaned up in `onStop()`
- Voice input uses a debounce pattern: each transcription resets a 2s timer, so the app waits for the user to finish speaking before submitting
- Domain filenames include `Date.now()` + `crypto.randomBytes(4)` to guarantee uniqueness (Auki domains return 409 on duplicate names)
- Domain data types are prefixed with `contextualizer-` to avoid collisions with other apps
- The domain ID is persisted in the browser's localStorage and auto-submitted to the server on each new login session
- Prettier: single quotes, semicolons, trailing commas, 100 char width, 2-space indent

## Swapping the VLM

To use a different vision-language model, replace or modify `src/services/MoondreamService.ts`. The interface is:

```typescript
async ask(imageBuffer: Buffer, question: string): Promise<string>
```

Options: self-hosted (Ollama, LLaVA), Google Gemini, OpenAI GPT-4o, Anthropic Claude, or the upcoming Auki VLM compute nodes. See the README for examples.

## Auki Domain API Reference

```
STORE:  POST {domainServerUrl}/api/v1/domains/{domainId}/data
        Headers: Authorization: Bearer {domainToken}, posemesh-client-id: mentra-glass
        Body: multipart/form-data with data-type in Content-Disposition

LOAD:   GET {domainServerUrl}/api/v1/domains/{domainId}/data/{dataId}?raw=1
        Returns raw bytes + Content-Type header

LIST:   GET {domainServerUrl}/api/v1/domains/{domainId}/data?data_type={type}
        Returns array of metadata objects with id, name, type
```

## Testing Locally

1. `cp .env.example .env` and fill in credentials
2. `bun install`
3. `bun run dev` (server starts on port 8000)
4. `ngrok http --url=your-subdomain.ngrok-free.app 8000`
5. Open the ngrok URL from the Mentra app webview on your phone
6. Log in with Auki credentials, set domain ID, press the glasses button to test
