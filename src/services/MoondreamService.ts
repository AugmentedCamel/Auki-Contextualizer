import axios from 'axios';

type LoggerLike = {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
};

const MOONDREAM_API_URL = (process.env.MOONDREAM_API_URL || 'https://api.moondream.ai/v1').replace(
  /\/+$/,
  '',
);
const MOONDREAM_API_KEY = process.env.MOONDREAM_API_KEY || '';

/**
 * MoondreamService
 * Sends an image + question to the Moondream VLM API and returns the text answer.
 */
export class MoondreamService {
  private readonly apiKey: string;
  private readonly apiUrl: string;

  constructor(private readonly logger: LoggerLike) {
    this.apiKey = MOONDREAM_API_KEY;
    this.apiUrl = MOONDREAM_API_URL;

    if (!this.apiKey) {
      this.logger.warn('[Moondream] MOONDREAM_API_KEY not set. Calls will fail.');
    }
  }

  /**
   * Send an image buffer + question to Moondream and get a text answer.
   */
  async ask(imageBuffer: Buffer, question: string): Promise<string> {
    if (!this.apiKey) {
      throw new Error('MOONDREAM_API_KEY is not configured');
    }

    const base64Image = imageBuffer.toString('base64');
    const imageDataUri = `data:image/jpeg;base64,${base64Image}`;

    this.logger.info(`[Moondream] Asking: "${question.slice(0, 80)}"`);

    const resp = await axios.post(
      `${this.apiUrl}/query`,
      {
        image_url: imageDataUri,
        question,
      },
      {
        headers: {
          'X-Moondream-Auth': this.apiKey,
          'Content-Type': 'application/json',
        },
        timeout: 60000,
      },
    );

    const answer = resp.data?.answer || resp.data?.result || resp.data?.text || '';
    if (!answer) {
      this.logger.warn(`[Moondream] Empty answer for question: "${question}"`);
      return 'No answer received.';
    }

    this.logger.info(`[Moondream] Answer: "${answer.slice(0, 100)}"`);
    return answer;
  }
}
