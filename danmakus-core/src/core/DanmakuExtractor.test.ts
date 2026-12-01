import { describe, expect, it } from 'bun:test';
import protobuf from 'protobufjs';
import { DanmakuExtractor } from './DanmakuExtractor.js';
import type { JsonataExtractionRuleSetV2 } from './DanmakuExtractionTypes.js';
import { decodeMsgPackPayload, encodeMsgPackPayload } from './CoreWebSocketCodec.js';

const TEST_PROTO = `
syntax = "proto3";
package test.live;

message GiftItem {
  string gift_name = 1;
  uint32 num = 2;
  uint32 price = 3;
}

message SampleEvent {
  uint64 uid = 1;
  string uname = 2;
  repeated GiftItem items = 3;
}
`;

const sampleEventType = protobuf.parse(TEST_PROTO, { keepCase: true }).root.lookupType('test.live.SampleEvent');

function encodePb(type: protobuf.Type, obj: Record<string, unknown>): string {
  const errMsg = type.verify(obj);
  if (errMsg) {
    throw new Error(errMsg);
  }
  return Buffer.from(type.encode(type.create(obj)).finish()).toString('base64');
}

const SAMPLE_RULE_SET: JsonataExtractionRuleSetV2 = {
  version: 2,
  protobufs: [{ name: 'test.live.SampleEvent', proto: TEST_PROTO }],
  prelude: `$scaled := function($v) { $number($v) / 1000 }`,
  rules: [
    {
      pattern: '^CHAT_MSG(:.*)?$',
      discardPatterns: ['^CHAT_MSG_MIRROR$'],
      expr: `{
        "danmaku": {
          "type": 0,
          "userId": $number(data.uid),
          "userName": data.uname,
          "message": data.text
        }
      }`,
    },
    {
      pattern: '^WATCH_UPDATE$',
      expr: `{
        "runtimeDelta": {
          "watchCount": $number(data.num)
        }
      }`,
    },
    {
      pattern: '^STREAM_STOP$',
      expr: `{
        "lifecycleSignal": {
          "stopLive": true,
          "liveId": data.live_key
        }
      }`,
    },
    {
      pattern: '^PB_BATCH$',
      expr: `(
        $m := $pb("test.live.SampleEvent", data.pb);
        $m ? [$m.items.{
          "danmaku": {
            "type": 1,
            "userId": $number($m.uid),
            "userName": $m.uname,
            "message": gift_name,
            "count": $number(num),
            "price": $scaled(price * num)
          }
        }]
      )`,
    },
  ],
};

describe('DanmakuExtractor', () => {
  const extractor = new DanmakuExtractor(SAMPLE_RULE_SET);

  it('does not extract anything before rules arrive', async () => {
    const idle = new DanmakuExtractor();
    expect(idle.getVersion()).toBe(0);
    expect(await idle.extract({ cmd: 'CHAT_MSG', data: { uid: 1, uname: 'a', text: 'hi' } }, 1, 1, 1)).toBeNull();
  });

  it('matches pattern with suffix, respects discardPatterns, and ignores unknown cmd', async () => {
    const matched = await extractor.extract(
      { cmd: 'CHAT_MSG:4:0', data: { uid: 42, uname: 'alice', text: 'hello' } },
      1001,
      8888,
      1710000000000,
    );
    expect(matched).toEqual({
      roomId: 1001,
      streamerUid: 8888,
      eventTsMs: 1710000000000,
      rulesVersion: 2,
      danmaku: {
        type: 0,
        userId: 42,
        userName: 'alice',
        message: 'hello',
      },
    });

    expect(
      await extractor.extract({ cmd: 'CHAT_MSG_MIRROR', data: { uid: 1, uname: 'a', text: 'x' } }, 1001, 8888, 1),
    ).toBeNull();
    expect(await extractor.extract({ cmd: 'UNKNOWN_CMD', data: {} }, 1001, 8888, 1)).toBeNull();
  });

  it('extracts runtimeDelta and lifecycleSignal payloads with rulesVersion stamped', async () => {
    const delta = await extractor.extract({ cmd: 'WATCH_UPDATE', data: { num: 1234 } }, 1001, 8888, 1);
    expect(delta?.runtimeDelta).toEqual({ watchCount: 1234 });
    expect(delta?.rulesVersion).toBe(2);

    const signal = await extractor.extract({ cmd: 'STREAM_STOP', data: { live_key: 'live_123' } }, 1001, 8888, 1);
    expect(signal?.lifecycleSignal).toEqual({ stopLive: true, liveId: 'live_123' });
  });

  it('decodes protobuf via $pb, applies prelude helpers, and splits array results in extractAll', async () => {
    const pbBase64 = encodePb(sampleEventType, {
      uid: 998877,
      uname: 'tester',
      items: [
        { gift_name: 'flower', num: 6, price: 100 },
        { gift_name: 'rocket', num: 2, price: 50000 },
      ],
    });

    const events = await extractor.extractAll({ cmd: 'PB_BATCH', data: { pb: pbBase64 } }, 1001, 8888, 1710000000000);
    expect(events.map((event) => event.danmaku)).toEqual([
      { type: 1, userId: 998877, userName: 'tester', message: 'flower', count: 6, price: 0.6 },
      { type: 1, userId: 998877, userName: 'tester', message: 'rocket', count: 2, price: 100 },
    ]);
  });

  it('drops the event when protobuf decoding fails', async () => {
    expect(await extractor.extract({ cmd: 'PB_BATCH', data: { pb: '!!not-pb!!' } }, 1, 1, 1)).toBeNull();
  });

  it('decodes protobuf cleanly when global Buffer is undefined (browser/webview environment)', async () => {
    const pbBase64 = encodePb(sampleEventType, {
      uid: 777666,
      uname: 'no-buffer-user',
      items: [{ gift_name: 'star', num: 1, price: 2000 }],
    });

    const originalBuffer = globalThis.Buffer;
    try {
      (globalThis as any).Buffer = undefined;
      const event = await extractor.extract({ cmd: 'PB_BATCH', data: { pb: pbBase64 } }, 1001, 8888, 1710000000000);
      expect(event?.danmaku).toEqual({
        type: 1,
        userId: 777666,
        userName: 'no-buffer-user',
        message: 'star',
        count: 1,
        price: 2,
      });
    } finally {
      globalThis.Buffer = originalBuffer;
    }
  });

  it('evaluates rule output as-is without client-side coercion layers', async () => {
    const evaluator = new DanmakuExtractor({
      version: 7,
      rules: [
        {
          pattern: '^RAW$',
          expr: `{
            "danmaku": {
              "type": 0,
              "userId": $number(data.id),
              "message": $string(data.blob.a[0])
            }
          }`,
        },
      ],
    });
    const event = await evaluator.extract({ cmd: 'RAW', data: { id: '42', blob: { a: [1] } } }, 1, 1, 1);
    expect(event?.danmaku).toEqual({ type: 0, userId: 42, message: '1' });
    expect(event?.rulesVersion).toBe(7);
  });

  it('rejects invalid rule sets atomically and keeps previous rules', async () => {
    const guarded = new DanmakuExtractor(SAMPLE_RULE_SET);
    expect(() => guarded.setRules({ version: 99, rules: [{ pattern: '(', expr: '{}' }] })).toThrow();
    expect(() => guarded.setRules({ version: 99, rules: [{ pattern: '^X$', expr: '{"danmaku": {' }] })).toThrow();
    expect(guarded.getVersion()).toBe(SAMPLE_RULE_SET.version);
    expect((await guarded.extract({ cmd: 'WATCH_UPDATE', data: { num: 1 } }, 1, 1, 1))?.rulesVersion).toBe(
      SAMPLE_RULE_SET.version,
    );
  });

  it('supports dynamically injecting new custom rules and protobuf schemas at runtime', async () => {
    const dynamicExtractor = new DanmakuExtractor();
    const customProto = `
syntax = "proto3";
package custom.game;
message BossRaidEvent {
  uint64 player_uid = 1;
  string player_uname = 2;
  string skill_name = 3;
  uint32 damage = 4;
}
`;
    const customType = protobuf.parse(customProto, { keepCase: true }).root.lookupType('custom.game.BossRaidEvent');
    const pbBase64 = encodePb(customType, {
      player_uid: 888999,
      player_uname: 'hero',
      skill_name: 'ultimate',
      damage: 99999,
    });

    dynamicExtractor.setRules({
      version: 1000,
      protobufs: [{ name: 'custom.game.BossRaidEvent', proto: customProto }],
      rules: [
        {
          pattern: '^BOSS_RAID_V2$',
          expr: `(
            $m := $pb("custom.game.BossRaidEvent", data.pb);
            $m ? {
              "danmaku": {
                "type": 20,
                "userId": $number($m.player_uid),
                "userName": $m.player_uname,
                "message": $m.skill_name,
                "price": $number($m.damage)
              }
            }
          )`,
        },
      ],
    });

    const event = await dynamicExtractor.extract({ cmd: 'BOSS_RAID_V2', data: { pb: pbBase64 } }, 1001, 8888, 1);
    expect(event?.danmaku).toEqual({
      type: 20,
      userId: 888999,
      userName: 'hero',
      message: 'ultimate',
      price: 99999,
    });
  });

  it('serializes and deserializes ExtractedUploadEvent via MessagePack seamlessly', async () => {
    const event = await extractor.extract(
      { cmd: 'CHAT_MSG', data: { uid: 12345678, uname: 'user', text: 'msgpack-roundtrip' } },
      1001,
      8888,
      1710000000000,
    );
    expect(event).not.toBeNull();

    const encoded = encodeMsgPackPayload(event);
    expect(encoded.length).toBeGreaterThan(0);

    const decoded = decodeMsgPackPayload<typeof event>(encoded);
    expect(decoded?.danmaku?.message).toBe('msgpack-roundtrip');
  });
});
