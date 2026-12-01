// 真实发布的主流 Chrome Windows x64 版本池 (Major, Full Version)
// 保证 major、build 与 patch 真实对应，杜绝随意随机生成导致版本号不合逻辑
interface ChromeProfile {
  major: number;
  fullVersion: string;
}

const CHROME_PROFILES: readonly ChromeProfile[] = [
  { major: 144, fullVersion: '144.0.7559.59' },
  { major: 143, fullVersion: '143.0.7499.41' },
  { major: 142, fullVersion: '142.0.7444.60' },
  { major: 141, fullVersion: '141.0.7390.55' },
  { major: 140, fullVersion: '140.0.7339.81' },
];

function selectRandomProfile(): ChromeProfile {
  const index = Math.floor(Math.random() * CHROME_PROFILES.length);
  return CHROME_PROFILES[index]!;
}

const activeProfile = selectRandomProfile();
const startupBilibiliUserAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${activeProfile.fullVersion} Safari/537.36`;

function toUrlString(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  if (typeof input === 'object' && input && 'url' in input) {
    return String((input as Request).url);
  }
  return String(input);
}

function shouldAttachBilibiliUserAgent(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return host.endsWith('.bilibili.com') || host === 'bilibili.com';
  } catch {
    return false;
  }
}

export function getStartupBilibiliUserAgent(): string {
  return startupBilibiliUserAgent;
}

export function getStartupBilibiliClientHints(): Record<string, string> {
  return {
    'Sec-Ch-Ua': `"Not A(Brand";v="8", "Chromium";v="${activeProfile.major}", "Google Chrome";v="${activeProfile.major}"`,
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-site',
  };
}

function resolveBilibiliSiteContext(targetUrl?: string): { origin: string; referer: string } {
  if (targetUrl) {
    try {
      const host = new URL(targetUrl).hostname.toLowerCase();
      if (host === 'live.bilibili.com' || host.endsWith('.live.bilibili.com')) {
        return {
          origin: 'https://live.bilibili.com',
          referer: 'https://live.bilibili.com/',
        };
      }
    } catch {
      // ignore invalid targetUrl and fall back to main site
    }
  }
  return {
    origin: 'https://www.bilibili.com',
    referer: 'https://www.bilibili.com/',
  };
}

export function populateBilibiliBrowserHeaders(headers: Headers, targetUrl?: string): void {
  const site = resolveBilibiliSiteContext(targetUrl);
  if (!headers.has('User-Agent')) {
    headers.set('User-Agent', startupBilibiliUserAgent);
  }
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json, text/plain, */*');
  }
  if (!headers.has('Accept-Language')) {
    headers.set('Accept-Language', 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7');
  }
  if (!headers.has('Origin')) {
    headers.set('Origin', site.origin);
  }
  if (!headers.has('Referer')) {
    headers.set('Referer', site.referer);
  }

  const hints = getStartupBilibiliClientHints();
  for (const [key, value] of Object.entries(hints)) {
    if (!headers.has(key)) {
      headers.set(key, value);
    }
  }
}

export function wrapBilibiliFetch(
  fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  const resolvedFetch = fetchImpl ?? globalThis.fetch.bind(globalThis);
  return async (input, init) => {
    const url = toUrlString(input);
    if (!shouldAttachBilibiliUserAgent(url)) {
      return resolvedFetch(input, init);
    }

    const headers = new Headers(init?.headers ?? {});
    populateBilibiliBrowserHeaders(headers, url);

    return resolvedFetch(input, {
      ...init,
      headers,
    });
  };
}
