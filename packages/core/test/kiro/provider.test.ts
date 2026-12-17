import { describe, expect, it } from 'vitest';
import { buildUpstreamAgentOptions, withProfileArn } from '../../src/kiro/provider.js';

describe('withProfileArn', () => {
  const members = ['a', 'profileArn', 'b'];

  it('adds the ARN at its schema position, replacing one already there', () => {
    expect(JSON.stringify(withProfileArn({ b: 1, a: 2 }, 'arn', members))).toBe(
      '{"a":2,"profileArn":"arn","b":1}',
    );
    expect(withProfileArn({ profileArn: 'old' }, 'new', members)).toEqual({ profileArn: 'new' });
  });

  it('without an ARN adds nothing', () => {
    expect(JSON.stringify(withProfileArn({ b: 1, a: 2 }, undefined, members))).toBe(
      '{"a":2,"b":1}',
    );
  });
});

describe('buildUpstreamAgentOptions', () => {
  it('derives maxFreeSockets from maxSockets instead of a fixed smaller cap', () => {
    // 写死一个更小的 free 上限，高峰过后多出来的热连接会被关掉，下一波重做 TLS
    // 握手；Node 默认 256 同理会在大池子上隐式截断。两处都靠这条断言挡住。
    expect(buildUpstreamAgentOptions(100)).toEqual({
      keepAlive: true,
      maxSockets: 100,
      maxFreeSockets: 100,
    });
    expect(buildUpstreamAgentOptions(1000).maxFreeSockets).toBe(1000);
  });
});
