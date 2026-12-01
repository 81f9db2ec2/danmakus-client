import { type CookieCloudResponse } from '../types/index.js';

export class CookieManager {
  private cookies: string = '';
  private lastUpdate: number = 0;
  private lastAttempt: number = 0;
  private lastSuccess: number = 0;
  private lastError: string | null = null;
  private updateTimer?: ReturnType<typeof setInterval>;
  private updateTask?: Promise<boolean>;

  onChanged?: () => void;

  private fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

  constructor(
    private key: string,
    private password: string,
    private host: string = 'https://cookie.danmakus.com',
    private refreshInterval: number = 3600, // 秒
    fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  ) {
    this.fetch = fetchImpl || globalThis.fetch.bind(globalThis);
  }

  /**
   * 启动定期更新Cookie
   */
  startPeriodicUpdate(): void {
    if (this.updateTimer) {
      return;
    }
    if (!this.isValid()) {
      void this.updateCookies();
    }
    this.updateTimer = setInterval(() => {
      void this.updateCookies();
    }, this.refreshInterval * 1000);
  }

  /**
   * 停止定期更新
   */
  stopPeriodicUpdate(): void {
    if (this.updateTimer) {
      clearInterval(this.updateTimer);
      this.updateTimer = undefined;
    }
  }

  /**
   * 更新Cookie信息
   */
  async updateCookies(): Promise<boolean> {
    if (this.updateTask) {
      return this.updateTask;
    }

    this.updateTask = (async () => {
      this.lastAttempt = Date.now();
      this.lastError = null;
      this.notifyChanged();

      try {
        console.log('正在从CookieCloud获取Cookie信息...');

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);

        try {
          const response = await this.fetch(`${this.host}/get/${this.key}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Connection': 'close'
            },
            body: JSON.stringify({ password: this.password }),
            signal: controller.signal
          });

          clearTimeout(timeoutId);

          if (response.ok) {
            const cookieData: CookieCloudResponse = await response.json();
            this.cookies = this.extractBilibiliCookies(cookieData);
            if (!this.cookies.trim()) {
              this.lastError = 'CookieCloud 未返回可用的 Bilibili Cookie';
              return false;
            }
            this.lastUpdate = Date.now();
            this.lastSuccess = this.lastUpdate;
            this.lastError = null;

            console.log('Cookie信息已更新');
            return true;
          }

          this.lastError = `CookieCloud HTTP ${response.status}`;
        } finally {
          clearTimeout(timeoutId);
        }
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        console.error('获取Cookie失败:', this.lastError);
      } finally {
        this.updateTask = undefined;
        this.notifyChanged();
      }

      return false;
    })();

    return this.updateTask;
  }

  /**
   * 从CookieCloud响应中提取Bilibili相关Cookie（按 name 去重，优先主域 .bilibili.com，符合 RFC 6265）
   */
  private extractBilibiliCookies(data: CookieCloudResponse): string {
    const nowSec = Date.now() / 1000;
    const domainPriority = (domain: string): number => {
      const normalized = domain.trim().toLowerCase().replace(/^\.+/, '');
      if (normalized === 'bilibili.com') {
        return 0;
      }
      if (normalized === 'live.bilibili.com') {
        return 1;
      }
      if (normalized.endsWith('.bilibili.com')) {
        return 2;
      }
      return -1;
    };

    const matchedEntries = Object.entries(data.cookie_data)
      .map(([domain, cookies]) => ({ domain, cookies, priority: domainPriority(domain) }))
      .filter((entry) => entry.priority >= 0)
      .sort((a, b) => a.priority - b.priority);

    const deduped = new Map<string, string>();
    for (const { cookies } of matchedEntries) {
      for (const cookie of Object.values(cookies)) {
        if (cookie.expires && cookie.expires < nowSec) {
          continue;
        }
        const name = typeof cookie.name === 'string' ? cookie.name.trim() : '';
        const value = typeof cookie.value === 'string' ? cookie.value.trim() : '';
        if (!name) {
          continue;
        }
        const existing = deduped.get(name);
        if (existing === undefined || (existing === '' && value !== '')) {
          deduped.set(name, value);
        }
      }
    }

    return Array.from(deduped.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join('; ');
  }

  /**
   * 获取当前Cookie字符串
   */
  getCookies(): string {
    return this.cookies;
  }

  /**
   * 检查Cookie是否有效（不为空且更新时间在有效期内）
   */
  isValid(): boolean {
    const now = Date.now();
    const maxAge = this.refreshInterval * 1000 * 2; // 允许Cookie过期2个周期

    return this.cookies.length > 0 && (now - this.lastUpdate) < maxAge;
  }

  getLastAttemptTime(): number {
    return this.lastAttempt;
  }

  getLastSuccessTime(): number {
    return this.lastSuccess;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  isSyncing(): boolean {
    return this.updateTask !== undefined;
  }

  private notifyChanged(): void {
    this.onChanged?.();
  }
}
