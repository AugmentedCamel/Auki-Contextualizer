import axios from 'axios';
import crypto from 'crypto';
import { AukiAuthService } from './AukiAuthService';

type LoggerLike = {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
};

export interface ContextLog {
  userId: string;
  imageDataId: string;
  question: string;
  answer: string;
  createdAt: string;
}

/**
 * DomainStorageService
 * Handles storing and retrieving data from Auki domains.
 * - Store images (contextualizer-image)
 * - Store log records (contextualizer-log)
 * - List log records
 * - Load raw data by ID
 */
export class DomainStorageService {
  constructor(
    private readonly auth: AukiAuthService,
    private readonly logger: LoggerLike,
  ) {}

  /**
   * Store a JPEG image on the Auki domain.
   * Returns the dataId assigned by the domain server.
   */
  async storeImage(userId: string, photo: { buffer: Buffer; mimeType: string; filename: string }): Promise<string> {
    const { domainToken, domainServerUrl } = await this.auth.ensureDomainAuth(userId);
    const domainId = this.auth.resolveDomainId(userId);

    this.logger.info(`[DomainStorage] Storing image: domainId=${domainId}, serverUrl=${domainServerUrl}, size=${photo.buffer.length}, mime=${photo.mimeType}`);

    // Build multipart/form-data manually
    const boundary = `----ContextImg${Date.now()}`;
    const uniqueName = `img_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.jpg`;
    const disposition = `Content-Disposition: form-data; name="${uniqueName}"; data-type="contextualizer-image"`;
    const header = `--${boundary}\r\n${disposition}\r\nContent-Type: ${photo.mimeType}\r\n\r\n`;
    const footer = `\r\n--${boundary}--\r\n`;

    const body = Buffer.concat([Buffer.from(header), photo.buffer, Buffer.from(footer)]);

    let resp;
    try {
      resp = await axios.post(
        `${domainServerUrl}/api/v1/domains/${encodeURIComponent(domainId)}/data`,
        body,
        {
          headers: {
            Authorization: `Bearer ${domainToken}`,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'posemesh-client-id': 'mentra-glass',
          },
          timeout: 30000,
          maxBodyLength: Infinity,
        },
      );
      this.logger.info(`[DomainStorage] Store image response: status=${resp.status}, data=${JSON.stringify(resp.data)}`);
    } catch (e: any) {
      const status = e?.response?.status;
      const respBody = e?.response?.data;
      this.logger.error(`[DomainStorage] Store image FAILED: status=${status}, body=${JSON.stringify(respBody)}, message=${e?.message}`);
      throw e;
    }

    const dataId = resp.data?.id || resp.data?.data?.[0]?.id;
    if (!dataId) throw new Error('Domain store returned no dataId');
    this.logger.info(`[DomainStorage] Stored image dataId=${dataId} for user=${userId}`);
    return dataId;
  }

  /**
   * Store a context log record (JSON) on the Auki domain.
   */
  async storeLog(userId: string, record: Omit<ContextLog, 'userId'>): Promise<string> {
    const { domainToken, domainServerUrl } = await this.auth.ensureDomainAuth(userId);
    const domainId = this.auth.resolveDomainId(userId);

    const json = JSON.stringify({ ...record, userId });
    const filename = `log_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.json`;
    const boundary = `----ContextLog${Date.now()}`;
    const disposition = `Content-Disposition: form-data; name="${filename}"; data-type="contextualizer-log"`;
    const header = `--${boundary}\r\n${disposition}\r\nContent-Type: application/json\r\n\r\n`;
    const footer = `\r\n--${boundary}--\r\n`;

    const body = Buffer.concat([Buffer.from(header), Buffer.from(json), Buffer.from(footer)]);

    this.logger.info(`[DomainStorage] Storing log: domainId=${domainId}, serverUrl=${domainServerUrl}`);

    let resp;
    try {
      resp = await axios.post(
        `${domainServerUrl}/api/v1/domains/${encodeURIComponent(domainId)}/data`,
        body,
        {
          headers: {
            Authorization: `Bearer ${domainToken}`,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'posemesh-client-id': 'mentra-glass',
          },
          timeout: 15000,
          maxBodyLength: Infinity,
        },
      );
      this.logger.info(`[DomainStorage] Store log response: status=${resp.status}, data=${JSON.stringify(resp.data)}`);
    } catch (e: any) {
      const status = e?.response?.status;
      const respBody = e?.response?.data;
      this.logger.error(`[DomainStorage] Store log FAILED: status=${status}, body=${JSON.stringify(respBody)}, message=${e?.message}`);
      throw e;
    }

    const dataId = resp.data?.id || resp.data?.data?.[0]?.id;
    if (!dataId) throw new Error('Domain store returned no dataId for log');
    this.logger.info(`[DomainStorage] Stored log dataId=${dataId} for user=${userId}`);
    return dataId;
  }

  /**
   * List context log records from the domain, newest first.
   */
  async listLogs(userId: string, limit = 6): Promise<ContextLog[]> {
    const { domainToken, domainServerUrl } = await this.auth.ensureDomainAuth(userId);
    const domainId = this.auth.resolveDomainId(userId);

    // List metadata by data_type
    this.logger.info(`[DomainStorage] Listing logs: domainId=${domainId}, serverUrl=${domainServerUrl}`);
    let listResp;
    try {
      listResp = await axios.get(
        `${domainServerUrl}/api/v1/domains/${encodeURIComponent(domainId)}/data`,
        {
          params: { data_type: 'contextualizer-log' },
          headers: {
            Authorization: `Bearer ${domainToken}`,
            'posemesh-client-id': 'mentra-glass',
          },
          timeout: 15000,
        },
      );
      this.logger.info(`[DomainStorage] List response: status=${listResp.status}, data=${JSON.stringify(listResp.data).slice(0, 500)}`);
    } catch (e: any) {
      const status = e?.response?.status;
      const respBody = e?.response?.data;
      this.logger.error(`[DomainStorage] List logs FAILED: status=${status}, body=${JSON.stringify(respBody)}, message=${e?.message}`);
      throw e;
    }

    const raw = listResp.data;
    const items: any[] = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw) ? raw : raw?.items || [];
    this.logger.info(`[DomainStorage] Found ${items.length} log entries`);

    // Load each record JSON
    const records: ContextLog[] = [];
    for (const item of items.slice(0, limit)) {
      try {
        const dataId = item.id || item.data_id;
        if (!dataId) continue;
        const raw = await this.loadRaw(userId, dataId);
        const parsed = JSON.parse(raw.buffer.toString('utf-8'));
        records.push(parsed as ContextLog);
      } catch (e: any) {
        this.logger.warn(`[DomainStorage] Failed to load log record: ${e?.message}`);
      }
    }

    // Sort newest first
    records.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return records;
  }

  /**
   * Load raw data by dataId from the domain (images, JSON, etc).
   */
  async loadRaw(
    userId: string,
    dataId: string,
  ): Promise<{ buffer: Buffer; contentType: string }> {
    const { domainToken, domainServerUrl } = await this.auth.ensureDomainAuth(userId);
    const domainId = this.auth.resolveDomainId(userId);

    const resp = await axios.get(
      `${domainServerUrl}/api/v1/domains/${encodeURIComponent(domainId)}/data/${encodeURIComponent(dataId)}`,
      {
        params: { raw: 1 },
        headers: {
          Authorization: `Bearer ${domainToken}`,
          'posemesh-client-id': 'mentra-glass',
        },
        responseType: 'arraybuffer',
        timeout: 15000,
      },
    );

    return {
      buffer: Buffer.from(resp.data),
      contentType: resp.headers['content-type'] || 'application/octet-stream',
    };
  }
}
