import axios from 'axios';

type LoggerLike = {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
};

/**
 * Per-user settings for the Auki domain connection.
 */
export interface AukiSettings {
  domainId: string;
}

const AUKI_API_BASE_URL = (process.env.AUKI_API_BASE_URL || 'https://api.auki.network').replace(
  /\/+$/,
  '',
);
const AUKI_DDS_BASE_URL = (process.env.AUKI_DDS_BASE_URL || 'https://dds.auki.network').replace(
  /\/+$/,
  '',
);
const AUKI_DEFAULT_DOMAIN_ID = process.env.AUKI_DEFAULT_DOMAIN_ID || process.env.AUKI_DOMAIN_ID || '';

if (!AUKI_DEFAULT_DOMAIN_ID) {
  console.warn('WARN: AUKI_DEFAULT_DOMAIN_ID not set; client must send x-domain-id header.');
}

/**
 * AukiAuthService
 * Handles Auki Network login (email/password), JWT token management,
 * domain authentication (3-tier), and per-user settings.
 */
export class AukiAuthService {
  private readonly logger: LoggerLike;
  private readonly setAukiAuthenticated: (userId: string, authed: boolean) => void;

  // Per-user tokens
  private aukiTokens = new Map<
    string,
    { accessToken: string; refreshToken: string; accessTokenExpiresAt: number }
  >();
  private perUserSettings = new Map<string, Partial<AukiSettings>>();

  // Per user+domain cached domain auth
  private domainAuthCache = new Map<
    string,
    { domainToken: string; domainServerUrl: string; exp?: number }
  >();
  private domainRefreshTimers = new Map<string, NodeJS.Timeout>();
  private domainAuthInflight = new Map<
    string,
    Promise<{ domainToken: string; domainServerUrl: string; exp?: number }>
  >();

  constructor(opts: {
    logger: LoggerLike;
    setAukiAuthenticated: (userId: string, authed: boolean) => void;
  }) {
    this.logger = opts.logger;
    this.setAukiAuthenticated = opts.setAukiAuthenticated;
  }

  /**
   * Authenticate with Auki Network using email/password.
   */
  public async login(userId: string, email: string, password: string): Promise<void> {
    const resp = await axios.post(
      `${AUKI_API_BASE_URL}/user/login`,
      { email, password },
      { timeout: 10000 },
    );
    const data = resp.data || {};
    const accessToken: string | undefined = data.access_token;
    const refreshToken: string | undefined = data.refresh_token;
    const expiresInSec: number = typeof data.expires_in === 'number' ? data.expires_in : 3600;

    if (!accessToken || !refreshToken) {
      throw new Error('Invalid response from Auki login');
    }

    this.aukiTokens.set(userId, {
      accessToken,
      refreshToken,
      accessTokenExpiresAt: Date.now() + expiresInSec * 1000,
    });

    this.setAukiAuthenticated(userId, true);
  }

  public getUserSessionAccessToken(userId: string): string {
    const t = this.aukiTokens.get(userId);
    if (!t?.accessToken) throw new Error('User not Auki-authenticated.');
    return t.accessToken;
  }

  public resolveDomainId(reqOrUserId: any): string {
    const headerVal =
      typeof reqOrUserId === 'object'
        ? (reqOrUserId.headers?.['x-domain-id'] as string | undefined)
        : undefined;
    const id = headerVal || this.getSettings(typeof reqOrUserId === 'string' ? reqOrUserId : undefined)?.domainId || AUKI_DEFAULT_DOMAIN_ID;
    if (!id) throw new Error('No domainId (set AUKI_DEFAULT_DOMAIN_ID or provide per-user override).');
    return id;
  }

  /**
   * Mint a fresh domain token from a session access token.
   * Two API calls: session token -> domains-access-token -> domain auth.
   */
  public async mintDomainTokenFromSession(
    sessionAccessToken: string,
    domainId: string,
  ): Promise<{ domainToken: string; domainServerUrl: string; exp?: number }> {
    // 1) domains-access-token
    this.logger.info(`[AuthService] Step 1: Requesting domains-access-token from ${AUKI_API_BASE_URL}/service/domains-access-token`);
    let datResp;
    try {
      datResp = await axios.post(
        `${AUKI_API_BASE_URL}/service/domains-access-token`,
        {},
        { headers: { Authorization: `Bearer ${sessionAccessToken}` }, timeout: 15000 },
      );
      this.logger.info(`[AuthService] Step 1 OK: status=${datResp.status}, has access_token=${!!datResp.data?.access_token}`);
    } catch (e: any) {
      const status = e?.response?.status;
      const body = e?.response?.data;
      this.logger.error(`[AuthService] Step 1 FAILED: status=${status}, body=${JSON.stringify(body)}, message=${e?.message}`);
      throw e;
    }
    const dat = datResp.data?.access_token;
    if (!dat) throw new Error('domains-access-token missing access_token');

    // 2) domain auth
    const domainAuthUrl = `${AUKI_DDS_BASE_URL}/api/v1/domains/${encodeURIComponent(domainId)}/auth`;
    this.logger.info(`[AuthService] Step 2: Domain auth POST ${domainAuthUrl} for domain=${domainId}`);
    let dAuth;
    try {
      dAuth = await axios.post(
        domainAuthUrl,
        {},
        {
          headers: {
            Authorization: `Bearer ${dat}`,
            'posemesh-client-id': 'mentra-glass',
          },
          timeout: 15000,
        },
      );
      this.logger.info(`[AuthService] Step 2 OK: status=${dAuth.status}, has access_token=${!!dAuth.data?.access_token}, has domain_server=${!!dAuth.data?.domain_server?.url}, exp=${dAuth.data?.exp}`);
    } catch (e: any) {
      const status = e?.response?.status;
      const body = e?.response?.data;
      this.logger.error(`[AuthService] Step 2 FAILED: status=${status}, body=${JSON.stringify(body)}, message=${e?.message}`);
      this.logger.error(`[AuthService] Domain auth error details — domainId=${domainId}, DDS_BASE=${AUKI_DDS_BASE_URL}, url=${domainAuthUrl}`);
      throw e;
    }
    const domainToken = dAuth.data?.access_token;
    const domainServerUrl = dAuth.data?.domain_server?.url;
    if (!domainToken || !domainServerUrl) {
      this.logger.error(`[AuthService] Domain auth response missing fields: access_token=${!!domainToken}, domain_server.url=${!!domainServerUrl}, full response=${JSON.stringify(dAuth.data)}`);
      throw new Error('Domain auth missing access_token or domain_server.url');
    }
    return { domainToken, domainServerUrl, exp: dAuth.data?.exp };
  }

  /**
   * Get a valid domain token, using cache + auto-refresh.
   */
  public async ensureDomainAuth(
    userId: string,
    explicitDomainId?: string,
  ): Promise<{ domainToken: string; domainServerUrl: string; exp?: number }> {
    const domainId = explicitDomainId || this.getSettings(userId)?.domainId || AUKI_DEFAULT_DOMAIN_ID;
    if (!domainId) throw new Error('No domainId configured.');
    const now = Date.now();
    const key = `${userId}:${domainId}`;

    // Cache hit
    const cached = this.domainAuthCache.get(key);
    if (cached && (typeof cached.exp !== 'number' || cached.exp - now > 60_000)) {
      return cached;
    }

    // Deduplicate concurrent mints
    const inFlight = this.domainAuthInflight.get(key);
    if (inFlight) return inFlight;

    const promise = (async () => {
      const sessionAccess = this.getUserSessionAccessToken(userId);
      this.logger.info(`[AuthService] Minting domain token user=${userId} domain=${domainId}`);
      const minted = await this.mintDomainTokenFromSession(sessionAccess, domainId);

      this.domainAuthCache.set(key, minted);

      // Schedule refresh
      const existingTimer = this.domainRefreshTimers.get(key);
      if (existingTimer) clearTimeout(existingTimer);
      let delayMs = 40 * 60 * 1000;
      if (typeof minted.exp === 'number') {
        delayMs = Math.max(60_000, minted.exp - now - 120_000);
      }
      const timer = setTimeout(async () => {
        try {
          this.domainAuthInflight.delete(key);
          const refreshed = await this.mintDomainTokenFromSession(
            this.getUserSessionAccessToken(userId),
            domainId,
          );
          this.domainAuthCache.set(key, refreshed);
          this.logger.info(`[AuthService] Domain token refreshed user=${userId}`);
        } catch (e: any) {
          this.logger.warn(`Domain token refresh failed: ${e?.message || e}`);
        } finally {
          try {
            await this.ensureDomainAuth(userId, domainId);
          } catch {}
        }
      }, delayMs);
      this.domainRefreshTimers.set(key, timer);

      return minted;
    })();

    this.domainAuthInflight.set(key, promise);
    try {
      return await promise;
    } finally {
      this.domainAuthInflight.delete(key);
    }
  }

  public getSettings(userId?: string): AukiSettings {
    const overrides = userId ? this.perUserSettings.get(userId) || {} : {};
    return {
      domainId: overrides.domainId || AUKI_DEFAULT_DOMAIN_ID,
    };
  }

  public updateSettings(userId: string, updates: Partial<AukiSettings>): void {
    const prev = this.perUserSettings.get(userId) || {};
    this.perUserSettings.set(userId, { ...prev, ...updates });
  }

  public onUserStop(userId: string): void {
    this.aukiTokens.delete(userId);
    const prefix = `${userId}:`;
    for (const [k, t] of Array.from(this.domainRefreshTimers.entries())) {
      if (k.startsWith(prefix)) {
        if (t) clearTimeout(t);
        this.domainRefreshTimers.delete(k);
      }
    }
    for (const k of Array.from(this.domainAuthInflight.keys())) {
      if (k.startsWith(prefix)) this.domainAuthInflight.delete(k);
    }
    for (const k of Array.from(this.domainAuthCache.keys())) {
      if (k.startsWith(prefix)) this.domainAuthCache.delete(k);
    }
    this.logger.info(`[AuthService] Cleaned up user=${userId}`);
  }
}
