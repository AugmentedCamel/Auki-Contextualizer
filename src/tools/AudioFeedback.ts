import type { AppSession } from '@mentra/sdk';

export type TTSOptions = {
  voice_id?: string;
  model_id?: string;
  voice_settings?: {
    stability?: number;
    similarity_boost?: number;
    style?: number;
    speed?: number;
  };
};

export enum FeedbackPriority {
  High = 'high',
  Low = 'low',
}

type TTSItem = {
  kind: 'tts';
  text: string;
  options?: TTSOptions;
  priority: FeedbackPriority;
};

type SFXItem = {
  kind: 'sfx';
  name: string;
  url: string;
  priority: FeedbackPriority;
};

type QueueItem = TTSItem | SFXItem;

type LoggerLike = {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
};

const SFX_FALLBACK_TTS: Record<string, string> = {
  photo_take: 'Photo captured.',
};

const SFX_LIBRARY: Record<string, string> = {
  photo_take: 'https://codeskulptor-demos.commondatastorage.googleapis.com/descent/spring.mp3',
};

export class AudioFeedback {
  private queue: QueueItem[] = [];
  private playing = false;
  private processing = false;
  private disposed = false;

  constructor(
    private readonly session: AppSession,
    private readonly logger?: LoggerLike,
  ) {}

  async speak(
    text: string,
    priority: FeedbackPriority = FeedbackPriority.Low,
    options?: TTSOptions,
  ): Promise<void> {
    if (this.disposed) return;
    if (!text?.trim()) return;

    const item: TTSItem = { kind: 'tts', text: text.trim(), options, priority };

    if (priority === FeedbackPriority.High) {
      if (this.playing || this.processing) {
        await this.tryStopTransport();
        this.queue = [item];
        this.processing = false;
        this.playing = false;
        this.ensureProcessing();
        return;
      }
      await this.playNow(item);
      return;
    }

    this.queue.push(item);
    this.ensureProcessing();
  }

  async playSFX(
    name: string,
    priority: FeedbackPriority = FeedbackPriority.Low,
  ): Promise<void> {
    if (this.disposed) return;
    const url = SFX_LIBRARY[name];
    if (!url) {
      this.logger?.warn?.(`SFX "${name}" not found`);
      return;
    }

    const item: SFXItem = { kind: 'sfx', name, url, priority };

    if (priority === FeedbackPriority.High) {
      if (this.playing) {
        this.queue = [item, ...this.queue.filter((q) => q.priority === FeedbackPriority.High)];
        this.ensureProcessing();
        return;
      }
      await this.playNow(item);
      this.ensureProcessing();
      return;
    }

    this.queue.push(item);
    this.ensureProcessing();
  }

  async PlaySFX(
    name: string,
    priority: FeedbackPriority = FeedbackPriority.Low,
  ): Promise<void> {
    return this.playSFX(name, priority);
  }

  clear(): void {
    this.queue = [];
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  async stopAll(): Promise<void> {
    try {
      this.clear();
      await this.tryStopTransport();
      this.processing = false;
      this.playing = false;
    } catch {}
  }

  private async tryStopTransport(timeoutMs = 700): Promise<void> {
    try {
      const audioApi: any = (this.session as any)?.audio;
      const candidates = ['stop', 'cancel', 'cancelSpeech', 'stopAudio', 'halt'];
      for (const fn of candidates) {
        if (typeof audioApi?.[fn] === 'function') {
          await Promise.race([
            Promise.resolve(audioApi[fn]()).catch(() => {}),
            new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
          ]);
          break;
        }
      }
    } catch {
    } finally {
      this.playing = false;
      this.processing = false;
    }
  }

  private ensureProcessing(): void {
    if (this.disposed || this.processing || this.playing || this.queue.length === 0) return;
    this.processing = true;
    this.processQueue()
      .catch((e) =>
        this.logger?.warn?.(
          `AudioFeedback queue stopped: ${e instanceof Error ? e.message : String(e)}`,
        ),
      )
      .finally(() => {
        this.processing = false;
      });
  }

  private async processQueue(): Promise<void> {
    while (!this.disposed && this.queue.length > 0) {
      const next = this.queue.shift()!;
      await this.playNow(next);
    }
  }

  private async playNow(item: QueueItem): Promise<void> {
    if (this.disposed) return;
    this.playing = true;
    try {
      if (!this.isSessionConnected()) {
        this.logger?.warn?.('Audio skipped: session not connected.');
        return;
      }

      if (item.kind === 'tts') {
        const res = await this.session.audio.speak(item.text, item.options);
        if (!res?.success) {
          const errMsg = res?.error ?? 'unknown error';
          if (/websocket not connected|closed/i.test(errMsg)) {
            this.logger?.warn?.(`TTS skipped: ${errMsg}`);
          } else {
            this.logger?.error?.(`TTS failed: ${errMsg}`);
          }
        }
      } else {
        let success = false;
        let error: string | undefined;
        const audioApi: any = (this.session as any).audio;
        if (typeof audioApi?.playAudio === 'function') {
          const res = await audioApi.playAudio({ audioUrl: item.url });
          success = !!res?.success;
          error = res?.error;
        } else {
          const fallback = SFX_FALLBACK_TTS[item.name];
          if (fallback) {
            const res = await this.session.audio.speak(fallback);
            success = !!res?.success;
            if (!success) error = res?.error ?? 'TTS fallback failed';
          } else {
            error = 'Audio.playAudio API not available';
          }
        }
        if (!success) {
          this.logger?.error?.(`SFX failed: ${error ?? 'unknown error'}`);
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger?.error?.(`${item.kind.toUpperCase()} exception: ${msg}`);
    } finally {
      this.playing = false;
    }
  }

  private isSessionConnected(): boolean {
    try {
      const s: any = this.session as any;
      const st = s?.connectionState || s?._connectionState;
      if (typeof st === 'string') {
        const v = st.toLowerCase();
        if (['open', 'opened', 'connected', 'ready'].includes(v)) return true;
        if (['closed', 'closing', 'disconnected'].includes(v)) return false;
      }
      const ws = s?.ws || s?._ws || s?.socket;
      if (ws && typeof ws.readyState === 'number') {
        return ws.readyState === 1;
      }
    } catch {}
    return true;
  }
}
