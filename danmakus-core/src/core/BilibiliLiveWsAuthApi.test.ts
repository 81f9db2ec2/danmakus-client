import { describe, expect, it } from 'bun:test';
import { BilibiliLiveWsAuthApi, BilibiliRiskControlError } from './BilibiliLiveWsAuthApi.js';
import { DanmakuClient } from './DanmakuClient.js';

function jsonResponse(body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      ...(headers ?? {}),
    },
  });
}

describe('BilibiliLiveWsAuthApi', () => {
  it('writes spi buvid3/buvid4 into Cookie header and uses live.bilibili.com Origin/Referer + web_location', async () => {
    const capturedDanmuRequests: Array<{ url: string; headers: Headers }> = [];
    const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.includes('/x/frontend/finger/spi')) {
        return jsonResponse({ code: 0, data: { b_3: 'SPI-B3-VALUEinfoc', b_4: 'SPI-B4-VALUE' } });
      }
      if (url.includes('/x/web-interface/nav')) {
        return jsonResponse({
          code: 0,
          data: {
            isLogin: true,
            mid: 123456,
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        });
      }
      if (url.includes('/xlive/web-room/v1/index/getDanmuInfo')) {
        capturedDanmuRequests.push({ url, headers });
        return jsonResponse({
          code: 0,
          data: {
            token: 'test-token-123',
            host_list: [{ host: 'broadcastlv.chat.bilibili.com', port: 2243, wss_port: 443 }],
          },
        });
      }
      if (url.includes('/room/v1/Room/room_init')) {
        return jsonResponse({ code: 0, data: { room_id: 1838155114 } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const api = new BilibiliLiveWsAuthApi(mockFetch);
    const config = await api.getRoomConfig(1838155114, 'SESSDATA=abc; DedeUserID=123456; ');

    expect(config.key).toBe('test-token-123');
    expect(config.buvid).toBe('SPI-B3-VALUEinfoc');
    expect(capturedDanmuRequests).toHaveLength(1);
    const req = capturedDanmuRequests[0]!;
    expect(req.url).toContain('web_location=444.8');
    expect(req.url).toContain('w_rid=');
    expect(req.headers.get('Origin')).toBe('https://live.bilibili.com');
    expect(req.headers.get('Referer')).toBe('https://live.bilibili.com/1838155114');
    const cookie = req.headers.get('Cookie') ?? '';
    expect(cookie).toContain('buvid3=SPI-B3-VALUEinfoc');
    expect(cookie).toContain('buvid4=SPI-B4-VALUE');
    expect(cookie.endsWith(';')).toBe(false);
  });

  it('does NOT replay getDanmuInfo immediately when Gaia -352 v_voucher is returned with buvid3 present', async () => {
    let danmuInfoCalls = 0;
    let spiCalls = 0;
    const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.includes('/x/frontend/finger/spi')) {
        spiCalls += 1;
        return jsonResponse({ code: 0, data: { b_3: 'NEW-B3', b_4: 'NEW-B4' } });
      }
      if (url.includes('/x/web-interface/nav')) {
        return jsonResponse({
          code: 0,
          data: {
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        });
      }
      if (url.includes('/xlive/web-room/v1/index/getDanmuInfo')) {
        danmuInfoCalls += 1;
        return jsonResponse(
          { code: -352, message: '-352', data: { v_voucher: 'voucher_gaia-test-1' } },
          { 'x-bili-gaia-vvoucher': 'voucher_gaia-test-1' },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const api = new BilibiliLiveWsAuthApi(mockFetch);
    let caught: unknown;
    try {
      await api.getRoomConfig(1838155114, 'SESSDATA=abc; DedeUserID=548122470; buvid3=EXISTING-B3; buvid4=EXISTING-B4');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BilibiliRiskControlError);
    const riskError = caught as BilibiliRiskControlError;
    expect(riskError.code).toBe(-352);
    expect(riskError.isGaiaChallenge).toBe(true);
    expect(riskError.vVoucher).toBe('voucher_gaia-test-1');
    expect(riskError.uid).toBe(548122470);
    expect(danmuInfoCalls).toBe(1);
    expect(spiCalls).toBe(0);
  });

  it('refreshes WBI keys and re-signs once when -352 occurs without v_voucher', async () => {
    let navCalls = 0;
    const danmuUrls: string[] = [];
    const mockFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.includes('/x/frontend/finger/spi')) {
        return jsonResponse({ code: 0, data: { b_3: 'REFRESHED-B3', b_4: 'REFRESHED-B4' } });
      }
      if (url.includes('/x/web-interface/nav')) {
        navCalls += 1;
        const suffix = navCalls === 1 ? '7cd084941338484aae1ad9425b84077c' : 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        return jsonResponse({
          code: 0,
          data: {
            isLogin: true,
            mid: 123456,
            wbi_img: {
              img_url: `https://i0.hdslb.com/bfs/wbi/${suffix}.png`,
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        });
      }
      if (url.includes('/xlive/web-room/v1/index/getDanmuInfo')) {
        danmuUrls.push(url);
        if (danmuUrls.length === 1) {
          return jsonResponse({ code: -352, message: '风控校验失败' });
        }
        return jsonResponse({
          code: 0,
          data: {
            token: 'recovered-token',
            host_list: [{ host: 'broadcastlv.chat.bilibili.com', port: 2243, wss_port: 443 }],
          },
        });
      }
      if (url.includes('/room/v1/Room/room_init')) {
        return jsonResponse({ code: 0, data: { room_id: 1838155114 } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const api = new BilibiliLiveWsAuthApi(mockFetch);
    const config = await api.getRoomConfig(1838155114, 'SESSDATA=abc; DedeUserID=123456; buvid3=OLD-B3; buvid4=OLD-B4');

    expect(config.key).toBe('recovered-token');
    expect(danmuUrls).toHaveLength(2);
    expect(danmuUrls[0]).not.toBe(danmuUrls[1]);
    expect(navCalls).toBe(3); // 1st WBI + 2nd refreshed WBI + getNavProfile
  });
});

describe('DanmakuClient -352 risk control cooldown', () => {
  it('activates escalating cooldown on Gaia -352 and clears immediately when cookie changes', async () => {
    let activeCookie = 'SESSDATA=old; DedeUserID=548122470; buvid3=OLD-B3';
    const client = new DanmakuClient({
      runtimeUrl: 'https://example.com/api/v2/core-runtime',
      cookieProvider: () => activeCookie,
      fetchImpl: async () => jsonResponse({ code: 0, data: { isLogin: false } }),
    }) as any;

    const gaiaErr = new BilibiliRiskControlError({
      roomId: 1838155114,
      uid: 548122470,
      vVoucher: 'voucher_test_1',
      hasCookie: true,
      hasBuvid3: true,
      rawMessage: '-352',
    });

    const beforeFirst = Date.now();
    const firstDisplay = client.applyRiskControlCooldown(
      { isGaiaChallenge: true, vVoucher: gaiaErr.vVoucher },
      1838155114,
      gaiaErr,
    );
    expect(firstDisplay.message).toContain('5 分钟');
    expect(client.riskControlStrikeCount).toBe(1);
    expect(client.riskControlCooldownUntil).toBeGreaterThanOrEqual(beforeFirst + 5 * 60 * 1000 - 50);

    const secondDisplay = client.applyRiskControlCooldown(
      { isGaiaChallenge: true, vVoucher: gaiaErr.vVoucher },
      1838155114,
      gaiaErr,
    );
    expect(secondDisplay.message).toContain('15 分钟');
    expect(client.riskControlStrikeCount).toBe(2);

    // 更换 Cookie 凭据后通过 authStateChanged 回调自动解除冷却
    activeCookie = 'SESSDATA=refreshed; DedeUserID=548122470; buvid3=NEW-B3';
    client.authManager.emitStateChanged?.();
    // 直接触发状态变更或调用内部清理判断
    if (client.riskControlCooldownUntil > 0) {
      await client.authManager.refreshState({ validateProfile: false, force: true });
    }
    expect(client.riskControlCooldownUntil).toBe(0);
    expect(client.riskControlStrikeCount).toBe(0);

    client.authManager.dispose();
  });
});
