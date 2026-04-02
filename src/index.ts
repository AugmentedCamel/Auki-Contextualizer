import { AppServer, AppSession, AuthenticatedRequest } from '@mentra/sdk';
import * as ejs from 'ejs';
import * as path from 'path';
import { AukiAuthService } from './services/AukiAuthService';
import { DomainStorageService } from './services/DomainStorageService';
import { MoondreamService } from './services/MoondreamService';
import { AudioFeedback, FeedbackPriority } from './tools/AudioFeedback';
import { ErrorFeedback } from './tools/ErrorFeedback';

const PACKAGE_NAME = process.env.PACKAGE_NAME ?? (() => { throw new Error('PACKAGE_NAME is not set in .env file'); })();
const MENTRAOS_API_KEY = process.env.MENTRAOS_API_KEY ?? (() => { throw new Error('MENTRAOS_API_KEY is not set in .env file'); })();
const PORT = parseInt(process.env.PORT || '3000');

// How long after a button press we wait for the user to start speaking (ms)
const VOICE_TIMEOUT_MS = 30_000;

// After the first transcription arrives, wait this long for more words before submitting (ms)
const VOICE_DEBOUNCE_MS = 2_000;

class ContextualizerApp extends AppServer {
  private auth: AukiAuthService;
  private domain: DomainStorageService;
  private moondream: MoondreamService;
  private audioFeedback = new Map<string, AudioFeedback>();
  private connectedUsers = new Map<string, { sessionId: string; aukiAuthenticated: boolean; lastSeen: number }>();
  private aukiLastReminderAt = new Map<string, number>();
  private processingLog = new Map<string, boolean>();

  // Per-user state for the "button press -> wait for voice" flow
  private waitingForVoice = new Map<string, {
    photo: { buffer: Buffer; mimeType: string; filename: string };
    timer: NodeJS.Timeout;
    debounceTimer?: NodeJS.Timeout;
    accumulatedText: string;
  }>();

  constructor() {
    super({
      packageName: PACKAGE_NAME,
      apiKey: MENTRAOS_API_KEY,
      port: PORT,
    });

    this.auth = new AukiAuthService({
      logger: this.logger,
      setAukiAuthenticated: (uid, authed) => {
        const existing = this.connectedUsers.get(uid) ?? { sessionId: '', aukiAuthenticated: false, lastSeen: 0 };
        existing.aukiAuthenticated = authed;
        existing.lastSeen = Date.now();
        this.connectedUsers.set(uid, existing);
      },
    });

    this.domain = new DomainStorageService(this.auth, this.logger);
    this.moondream = new MoondreamService(this.logger);

    this.setupRoutes();
  }

  protected async onSession(session: AppSession, sessionId: string, userId: string): Promise<void> {
    this.logger.info(`Session started for user ${userId}`);

    const feedback = new AudioFeedback(session, this.logger);
    this.audioFeedback.set(userId, feedback);

    this.connectedUsers.set(userId, { sessionId, aukiAuthenticated: false, lastSeen: Date.now() });

    feedback.speak('Welcome to Contextualizer. Please login to Auki on your phone.', FeedbackPriority.Low);
    this.aukiLastReminderAt.set(userId, Date.now());

    // Button press: capture photo, then wait for voice input
    session.events.onButtonPress(async (button) => {
      if (button.pressType !== 'short') return;

      const info = this.connectedUsers.get(userId);
      if (!info?.aukiAuthenticated) {
        const fb = this.audioFeedback.get(userId);
        await fb?.speak('Please log in to Auki first.', FeedbackPriority.High);
        return;
      }

      if (this.processingLog.get(userId)) {
        const fb = this.audioFeedback.get(userId);
        await fb?.speak('Still processing. Please wait.', FeedbackPriority.Low);
        return;
      }

      // If already waiting for voice from a previous press, cancel it
      this.cancelVoiceWait(userId);

      try {
        const fb = this.audioFeedback.get(userId);
        const photo = await session.camera.requestPhoto();
        this.logger.info(`Photo captured for user ${userId}`);

        await fb?.speak('Photo captured. What would you like to log?', FeedbackPriority.High);

        // Set up a timeout: if no voice input arrives, use a default question
        const timer = setTimeout(async () => {
          const pending = this.waitingForVoice.get(userId);
          if (!pending) return;
          this.waitingForVoice.delete(userId);
          this.logger.info(`Voice timeout for user ${userId}, using default question`);
          await this.processLog(userId, pending.photo, 'Describe what you see.');
        }, VOICE_TIMEOUT_MS);

        this.waitingForVoice.set(userId, {
          photo: { buffer: photo.buffer, mimeType: photo.mimeType, filename: photo.filename },
          timer,
          accumulatedText: '',
        });
      } catch (e: any) {
        this.logger.error(`Error capturing photo: ${e?.message}`);
        const fb = this.audioFeedback.get(userId);
        await fb?.speak('Failed to capture photo.', FeedbackPriority.High);
      }
    });

    // Voice input: debounce transcriptions to capture full sentences
    session.events.onTranscription(async (transcript) => {
      const text = (transcript.text || '').trim();
      if (!text) return;

      const pending = this.waitingForVoice.get(userId);
      if (!pending) return; // No photo waiting, ignore

      // Accumulate the latest transcription (STT may send the full sentence each time, or partials)
      pending.accumulatedText = text;

      // Reset the debounce: wait for silence before submitting
      if (pending.debounceTimer) clearTimeout(pending.debounceTimer);
      pending.debounceTimer = setTimeout(async () => {
        const current = this.waitingForVoice.get(userId);
        if (!current) return;

        const question = current.accumulatedText.trim();
        clearTimeout(current.timer);
        this.waitingForVoice.delete(userId);

        this.logger.info(`Voice input for user ${userId}: "${question}"`);
        await this.processLog(userId, current.photo, question || 'Describe what you see.');
      }, VOICE_DEBOUNCE_MS);
    });

    // Periodic auth reminder
    setInterval(() => {
      const userInfo = this.connectedUsers.get(userId);
      if (userInfo && !userInfo.aukiAuthenticated) {
        const last = this.aukiLastReminderAt.get(userId) ?? 0;
        if (Date.now() - last >= 60000) {
          const fb = this.audioFeedback.get(userId);
          fb?.speak('Please log in to Auki using the webview on your phone.', FeedbackPriority.Low);
          this.aukiLastReminderAt.set(userId, Date.now());
        }
      }
    }, 10000);
  }

  /**
   * Core flow: store image -> ask Moondream -> store log -> speak answer
   */
  private async processLog(
    userId: string,
    photo: { buffer: Buffer; mimeType: string; filename: string },
    question: string,
  ): Promise<void> {
    const fb = this.audioFeedback.get(userId);
    this.processingLog.set(userId, true);

    try {
      await fb?.speak('Analyzing...', FeedbackPriority.Low);

      // 1. Store image on Auki domain
      let imageDataId: string;
      try {
        imageDataId = await this.domain.storeImage(userId, photo);
      } catch (e: any) {
        this.logger.error(`Failed to store image: ${e?.message}`);
        ErrorFeedback.push(userId, 'auki', `Failed to store image: ${e?.message}`);
        await fb?.speak('Failed to store image on Auki domain.', FeedbackPriority.High);
        return;
      }

      // 2. Send to Moondream VLM
      let answer: string;
      try {
        answer = await this.moondream.ask(photo.buffer, question);
      } catch (e: any) {
        this.logger.error(`Moondream failed: ${e?.message}`);
        ErrorFeedback.push(userId, 'moondream', `Analysis failed: ${e?.message}`);
        await fb?.speak('Analysis failed. Please try again.', FeedbackPriority.High);
        return;
      }

      // 3. Store log record on domain
      try {
        await this.domain.storeLog(userId, {
          imageDataId,
          question,
          answer,
          createdAt: new Date().toISOString(),
        });
      } catch (e: any) {
        this.logger.warn(`Failed to store log record: ${e?.message}`);
        // Non-fatal: we still speak the answer
      }

      // 4. Speak the answer
      await fb?.speak(answer, FeedbackPriority.High);
    } catch (e: any) {
      this.logger.error(`Log processing error: ${e?.message}`);
      await fb?.speak('Something went wrong. Please try again.', FeedbackPriority.High);
    } finally {
      this.processingLog.set(userId, false);
    }
  }

  private cancelVoiceWait(userId: string): void {
    const pending = this.waitingForVoice.get(userId);
    if (pending) {
      clearTimeout(pending.timer);
      if (pending.debounceTimer) clearTimeout(pending.debounceTimer);
      this.waitingForVoice.delete(userId);
    }
  }

  protected async onStop(sessionId: string, userId: string, reason: string): Promise<void> {
    this.logger.info(`Session stopped for user ${userId}, reason: ${reason}`);

    this.cancelVoiceWait(userId);

    const feedback = this.audioFeedback.get(userId);
    feedback?.dispose();
    this.audioFeedback.delete(userId);

    this.connectedUsers.delete(userId);
    this.aukiLastReminderAt.delete(userId);
    this.processingLog.delete(userId);

    this.auth.onUserStop(userId);
  }

  private setupRoutes(): void {
    const app = this.getExpressApp();

    // --- Auth routes ---

    app.post('/api/auki/login', async (req: any, res: any) => {
      const userId = (req as AuthenticatedRequest).authUserId;
      if (!userId) return res.status(401).json({ error: 'Not authenticated' });

      const { email, password } = req.body || {};
      if (!email || !password) return res.status(400).json({ error: 'Missing email or password' });

      try {
        await this.auth.login(userId, email, password);
        this.logger.info(`[Login] Auki login succeeded for user=${userId}, attempting domain pre-auth...`);
        try {
          const domainId = this.auth.resolveDomainId(userId);
          this.logger.info(`[Login] Pre-auth using domainId=${domainId}`);
          await this.auth.ensureDomainAuth(userId);
          this.logger.info(`[Login] Domain pre-auth succeeded for user=${userId}`);
        } catch (e: any) {
          const status = e?.response?.status;
          const body = e?.response?.data;
          this.logger.warn(`[Login] Domain pre-auth failed: status=${status}, body=${JSON.stringify(body)}, message=${e?.message}`);
          ErrorFeedback.push(userId, 'auki', `Domain pre-auth failed (${status}): ${JSON.stringify(body) || e?.message}`);
        }
        res.json({ ok: true });
      } catch (e: any) {
        const status = e?.response?.status;
        const body = e?.response?.data;
        const detail = body?.message || body?.detail || e?.message || 'Login failed';
        this.logger.error(`[Login] Login failed: status=${status}, body=${JSON.stringify(body)}, message=${e?.message}`);
        res.status(401).json({ error: 'Login failed', detail });
      }
    });

    // --- Settings routes ---

    app.get('/api/auki/settings', (req: any, res: any) => {
      const userId = (req as AuthenticatedRequest).authUserId;
      if (!userId) return res.status(401).json({ error: 'Not authenticated' });
      res.json({ ok: true, settings: this.auth.getSettings(userId) });
    });

    app.post('/api/auki/settings', async (req: any, res: any) => {
      const userId = (req as AuthenticatedRequest).authUserId;
      if (!userId) return res.status(401).json({ error: 'Not authenticated' });
      const { domainId } = req.body || {};
      if (domainId) {
        this.logger.info(`[Settings] Updating domainId=${domainId} for user=${userId}`);
        this.auth.updateSettings(userId, { domainId });
        // Try to authenticate with the new domain immediately
        try {
          await this.auth.ensureDomainAuth(userId, domainId);
          this.logger.info(`[Settings] Domain auth succeeded for new domainId=${domainId}`);
        } catch (e: any) {
          const status = e?.response?.status;
          const body = e?.response?.data;
          this.logger.warn(`[Settings] Domain auth failed for new domainId=${domainId}: status=${status}, body=${JSON.stringify(body)}, message=${e?.message}`);
        }
      }
      res.json({ ok: true, settings: this.auth.getSettings(userId) });
    });

    // --- Library routes ---

    app.get('/api/library', async (req: any, res: any) => {
      const userId = (req as AuthenticatedRequest).authUserId;
      if (!userId) return res.status(401).json({ error: 'Not authenticated' });

      const limit = Math.min(parseInt(req.query?.limit || '6') || 6, 20);
      try {
        const items = await this.domain.listLogs(userId, limit);
        const mapped = items.map((item) => ({
          imageUrl: `/media/${item.imageDataId}`,
          question: item.question,
          answer: item.answer,
          createdAt: item.createdAt,
        }));
        res.json({ items: mapped });
      } catch (e: any) {
        this.logger.error(`Library list failed: ${e?.message}`);
        res.status(500).json({ error: 'Failed to load library', detail: e?.message });
      }
    });

    // Proxy media from domain storage
    app.get('/media/:dataId', async (req: any, res: any) => {
      const userId = (req as AuthenticatedRequest).authUserId;
      if (!userId) return res.status(401).json({ error: 'Not authenticated' });
      try {
        const { buffer, contentType } = await this.domain.loadRaw(userId, req.params.dataId);
        res.set({ 'Content-Type': contentType, 'Cache-Control': 'max-age=3600' });
        res.send(buffer);
      } catch {
        res.status(404).json({ error: 'Media not found' });
      }
    });

    // Stop TTS
    app.post('/audio/stop', async (req: any, res: any) => {
      const userId = (req as AuthenticatedRequest).authUserId;
      if (!userId) return res.status(401).json({ error: 'Not authenticated' });
      try {
        await this.audioFeedback.get(userId)?.stopAll();
        res.json({ ok: true });
      } catch {
        res.status(500).json({ error: 'Failed to stop audio' });
      }
    });

    // Connected users
    app.get('/api/users', (_req: any, res: any) => {
      const users = Array.from(this.connectedUsers.entries()).map(([userId, info]) => ({
        userId,
        sessionId: info.sessionId,
        aukiAuthenticated: info.aukiAuthenticated,
        lastSeen: info.lastSeen,
      }));
      res.json({ users });
    });

    // Error feedback SSE
    ErrorFeedback.registerRoutes(app, (req: any) => (req as AuthenticatedRequest).authUserId);

    // --- Webview routes ---

    app.get('/webview', async (req: any, res: any) => {
      const userId = (req as AuthenticatedRequest).authUserId;
      if (!userId) {
        res.status(401).send('<html><body style="background:#000;color:#fff;text-align:center;padding:50px;font-family:sans-serif"><h1>Please open this page from the Mentra app</h1></body></html>');
        return;
      }

      const aukiState = this.connectedUsers.get(userId);
      if (!aukiState?.aukiAuthenticated) {
        const html = await ejs.renderFile(path.join(process.cwd(), 'views', 'auki-signin.ejs'), {});
        res.send(html);
        return;
      }

      // Check if domain ID is configured — if not, show onboarding
      const settings = this.auth.getSettings(userId);
      if (!settings?.domainId) {
        const html = await ejs.renderFile(path.join(process.cwd(), 'views', 'onboarding.ejs'), {});
        res.send(html);
        return;
      }

      const html = await ejs.renderFile(path.join(process.cwd(), 'views', 'library.ejs'), {});
      res.send(html);
    });

    app.get('/settings', async (req: any, res: any) => {
      const userId = (req as AuthenticatedRequest).authUserId;
      if (!userId) {
        res.status(401).send('<html><body style="background:#000;color:#fff;text-align:center;padding:50px;font-family:sans-serif"><h1>Please open this page from the Mentra app</h1></body></html>');
        return;
      }

      const aukiState = this.connectedUsers.get(userId);
      if (!aukiState?.aukiAuthenticated) {
        const html = await ejs.renderFile(path.join(process.cwd(), 'views', 'auki-signin.ejs'), {});
        res.send(html);
        return;
      }

      const html = await ejs.renderFile(path.join(process.cwd(), 'views', 'auki-settings.ejs'), {});
      res.send(html);
    });

    app.get('/library', async (req: any, res: any) => {
      const userId = (req as AuthenticatedRequest).authUserId;
      if (!userId) return res.status(401).send('Not authenticated');
      const html = await ejs.renderFile(path.join(process.cwd(), 'views', 'library.ejs'), {});
      res.send(html);
    });
  }
}

const app = new ContextualizerApp();
app.start().catch(console.error);
