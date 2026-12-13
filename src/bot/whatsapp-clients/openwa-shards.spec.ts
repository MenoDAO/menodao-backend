import { normalizeGatewayUrl, parseShards, pickShard } from './openwa-shards';

describe('OpenWA shards', () => {
  it('parses name=url pairs and normalizes origins', () => {
    expect(
      parseShards('a=http://10.0.0.1:2875/, b=http://10.0.0.2:2875', undefined),
    ).toEqual([
      { name: 'a', url: 'http://10.0.0.1:2875' },
      { name: 'b', url: 'http://10.0.0.2:2875' },
    ]);
  });

  it('falls back to OPENWA_API_URL as a single shard', () => {
    expect(parseShards(undefined, 'http://10.0.0.1:2875')).toEqual([
      { name: 'default', url: 'http://10.0.0.1:2875' },
    ]);
  });

  it('rejects URLs with credentials, paths or other schemes', () => {
    expect(() => normalizeGatewayUrl('http://u:p@10.0.0.1:2875')).toThrow();
    expect(() => normalizeGatewayUrl('http://10.0.0.1:2875/api')).toThrow();
    expect(() => normalizeGatewayUrl('file:///etc/passwd')).toThrow();
    expect(() => parseShards('nourl', undefined)).toThrow();
  });

  it('places a new session on the least-loaded shard under capacity', () => {
    const shards = [
      { name: 'a', url: 'http://a' },
      { name: 'b', url: 'http://b' },
    ];
    const counts = new Map([
      ['http://a', 40],
      ['http://b', 12],
    ]);
    expect(pickShard(shards, counts, 100)?.name).toBe('b');
    counts.set('http://b', 100);
    expect(pickShard(shards, counts, 100)?.name).toBe('a');
    counts.set('http://a', 100);
    expect(pickShard(shards, counts, 100)).toBeNull();
  });
});
