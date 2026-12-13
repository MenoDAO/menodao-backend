/**
 * OpenWA gateway shards. One gateway process holds a bounded number of linked
 * numbers, so capacity grows by adding shards, not by scaling one gateway.
 *
 *   OPENWA_GATEWAYS="menodao-openwa-1=http://172.31.44.154:2875,menodao-openwa-2=http://..."
 *   OPENWA_SHARD_CAPACITY=100
 *
 * A new session goes to the configured shard with the fewest sessions that is
 * still under capacity. Existing sessions keep the shard recorded on their row.
 */
export interface OpenWaShard {
  name: string;
  url: string;
}

export function normalizeGatewayUrl(raw: string): string {
  const url = new URL(raw.trim());
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('OpenWA gateway URL must be http or https');
  if (url.username || url.password || url.search || url.hash)
    throw new Error(
      'OpenWA gateway URL must not carry credentials, a query or a fragment',
    );
  if (url.pathname !== '/' && url.pathname !== '')
    throw new Error('OpenWA gateway URL must be an origin without a path');
  return url.origin;
}

export function parseShards(
  gateways: string | undefined,
  fallbackUrl: string | undefined,
): OpenWaShard[] {
  const shards: OpenWaShard[] = [];
  for (const entry of (gateways ?? '').split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0)
      throw new Error(`OPENWA_GATEWAYS entry "${trimmed}" needs name=url`);
    shards.push({
      name: trimmed.slice(0, eq).trim(),
      url: normalizeGatewayUrl(trimmed.slice(eq + 1)),
    });
  }
  if (!shards.length && fallbackUrl) {
    shards.push({ name: 'default', url: normalizeGatewayUrl(fallbackUrl) });
  }
  return shards;
}

/** Least-loaded shard under capacity, or null when every shard is full. */
export function pickShard(
  shards: OpenWaShard[],
  sessionCounts: Map<string, number>,
  capacity: number,
): OpenWaShard | null {
  let best: OpenWaShard | null = null;
  let bestCount = Infinity;
  for (const shard of shards) {
    const count = sessionCounts.get(shard.url) ?? 0;
    if (count < capacity && count < bestCount) {
      best = shard;
      bestCount = count;
    }
  }
  return best;
}
