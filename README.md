# Auki Contextualizer

A [Mentra](https://mentra.glass) smart glasses app that captures photos, takes voice questions, analyzes them with a cloud vision-language model ([Moondream](https://moondream.ai)), and stores the image + Q&A logs on an [Auki Domain](https://auki.network) (decentralized spatial storage).

## How It Works

1. **Login** -- Open the webview on your phone and sign in with your Auki Network account
2. **Set Domain** -- Enter your Auki Domain ID in settings (persisted across sessions)
3. **Press the button** -- Press the button on your Mentra glasses to capture a photo
4. **Ask a question** -- Speak your question or remark (e.g. "what plant is this?"). You have ~30 seconds, and it waits for you to finish speaking before submitting
5. **Get an answer** -- The photo + question are sent to the Moondream VLM. The answer is spoken back through the glasses via TTS
6. **Browse logs** -- Your last 6 image + Q&A entries are visible in the library webview on your phone

## Prerequisites

- [Bun](https://bun.sh) (v1.0+) or Node.js 18-22
- [ngrok](https://ngrok.com) account (free tier works) with a reserved domain
- [Mentra Developer Account](https://console.mentra.glass) -- for API key and package name
- [Auki Network Account](https://console.auki.network) -- for domain storage
- [Moondream API Key](https://moondream.ai) -- for cloud VLM analysis

## Setting Up Auki

1. Go to the [Auki Console](https://console.auki.network)
2. Create or join an **Organization**
3. Navigate to **Domains** > **Create Domain**
4. Copy the **Domain ID** (UUID format: `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`)
5. You'll paste this into the app's settings page after logging in

The domain is where your photos and log records are stored. Each image is stored as `contextualizer-image` and each Q&A record as `contextualizer-log`.

## Installation

```bash
git clone https://github.com/nickolasmv/Auki-Contextualizer.git
cd Auki-Contextualizer
bun install
```

## Configuration

Copy the example env file and fill in your credentials:

```bash
cp .env.example .env
```

Edit `.env`:

```env
# From https://console.mentra.glass
MENTRAOS_API_KEY=your_mentra_api_key
PACKAGE_NAME=com.yourcompany.contextualizer

# From https://moondream.ai
MOONDREAM_API_KEY=your_moondream_api_key

# Optional: set a default domain ID (can also be set per-user in the webview)
AUKI_DEFAULT_DOMAIN_ID=your-domain-uuid
```

The Auki API URLs default to production and typically don't need to be changed.

## Running Locally

Start the dev server (hot-reload):

```bash
bun run dev
```

The Mentra SDK starts on **port 8000**. In a separate terminal, start ngrok:

```bash
ngrok http --url=your-subdomain.ngrok-free.app 8000
```

Or use the built-in script (uses `auki-contextualizer.ngrok-free.app`):

```bash
bun run ngrok
```

Then open the ngrok URL in the Mentra webview on your phone.

## Project Structure

```
src/
  index.ts                         # ContextualizerApp entry point
  services/
    AukiAuthService.ts             # Auki login, 3-tier token management, auto-refresh
    DomainStorageService.ts        # Store/list/load images + logs on Auki domains
    MoondreamService.ts            # Moondream cloud VLM API client
  tools/
    AudioFeedback.ts               # TTS/SFX priority queue per session
    ErrorFeedback.ts               # SSE error broadcast to webviews
views/
  auki-signin.ejs                  # Login page
  auki-settings.ejs                # Domain ID configuration
  library.ejs                      # Browse recent logs (image + Q&A cards)
  logo.svg                         # Auki logo
```

## API Routes

| Route | Method | Description |
|-------|--------|-------------|
| `/webview` | GET | Main view (login or library) |
| `/settings` | GET | Domain ID settings page |
| `/library` | GET | Library page |
| `/api/auki/login` | POST | Authenticate with Auki Network |
| `/api/auki/settings` | GET/POST | Get/update domain ID |
| `/api/library` | GET | List recent logs (`?limit=6`) |
| `/media/:dataId` | GET | Proxy image from domain storage |
| `/audio/stop` | POST | Stop TTS playback |

## Auki Domain Data Types

| Data Type | Content | Format |
|-----------|---------|--------|
| `contextualizer-image` | Captured photo | JPEG binary |
| `contextualizer-log` | Q&A record | JSON: `{ userId, imageDataId, question, answer, createdAt }` |

## How Auki Auth Works

The app uses a 3-tier token system:

1. **User Login** -- `POST /user/login` with email/password returns an access token
2. **Domains Access Token** -- Exchange the access token for a domains-access-token (DAT)
3. **Domain Token** -- Authenticate against a specific domain using the DAT, returns a domain token + domain server URL

Domain tokens are cached in-memory and auto-refreshed ~2 minutes before expiry. All tokens are cleaned up when a session ends.

## Using a Different VLM

The app uses [Moondream](https://moondream.ai) by default, but the VLM is a single service file (`src/services/MoondreamService.ts`) with one method: `ask(imageBuffer, question) -> answer`. You can swap it out for any vision-language model.

### Option 1: Self-hosted VLM on your local network

Run an open-source VLM (e.g. [LLaVA](https://github.com/haotian-liu/LLaVA), [Moondream local](https://github.com/vikhyat/moondream), [Ollama](https://ollama.com) with a vision model) on your own machine or server. Point the service at your local IP:

```env
MOONDREAM_API_URL=http://192.168.1.100:8080/v1
```

Then adapt the `ask()` method in `MoondreamService.ts` to match your model's API format.

### Option 2: Auki VLM Compute Node (coming soon)

The [Auki Network](https://auki.network) is building decentralized VLM compute nodes. Once available, you can point the app at an Auki compute node endpoint instead. The reference project ([Auki-Mentra-CV](https://github.com/nickolasmv/Auki-Mentra-CV)) already has a working implementation of this via both HTTP and WebSocket — see `AukiService.ts` for the job submission pattern.

### Option 3: Google Gemini

Use [Gemini's vision API](https://ai.google.dev/docs) by replacing `MoondreamService.ts` with a Gemini client. Install the SDK:

```bash
bun add @google/generative-ai
```

Then create a new service that sends the image + question to Gemini:

```typescript
import { GoogleGenerativeAI } from '@google/generative-ai';

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!);

export class GeminiService {
  async ask(imageBuffer: Buffer, question: string): Promise<string> {
    const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash' });
    const result = await model.generateContent([
      question,
      { inlineData: { data: imageBuffer.toString('base64'), mimeType: 'image/jpeg' } },
    ]);
    return result.response.text();
  }
}
```

Wire it up in `src/index.ts` by replacing `MoondreamService` with your new service.

### Option 4: OpenAI GPT-4o / Claude

Any VLM with a vision API works. The pattern is always the same -- replace the `ask()` method to send a base64 image + text prompt to your preferred API and return the text response.

### How to swap

1. Create a new service file in `src/services/` (or modify `MoondreamService.ts`)
2. Implement `async ask(imageBuffer: Buffer, question: string): Promise<string>`
3. Update the import in `src/index.ts`
4. Add any new env vars to `.env` and `.env.example`

## Reference

This project was built based on the [Auki-Mentra-CV](https://github.com/nickolasmv/Auki-Mentra-CV) app, which implements real-time streaming CV with Auki VLM compute nodes. The Contextualizer simplifies that to single-shot photo capture with the Moondream cloud API.

## Links

- [Mentra Developer Console](https://console.mentra.glass)
- [Auki Network Console](https://console.auki.network)
- [Auki Network](https://auki.network)
- [Moondream](https://moondream.ai)
- [ngrok](https://ngrok.com)
- [Bun](https://bun.sh)

## License

MIT
