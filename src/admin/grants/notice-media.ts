import { Parser } from 'htmlparser2';

// Only accept publisher media, never a URL supplied by the dashboard.
function approved(raw: unknown, base: string) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 1800) return;
  try {
    const url = new URL(raw.trim(), base);
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      !url.hostname.endsWith('.gov')
    )
      return;
    const path = decodeURIComponent(url.pathname).toLowerCase();
    if (
      /logo|favicon|icon|seal|default|placeholder|generic|spacer|pixel|grants[-_]?gov|social[-_]?share|tracking|\.svg$/.test(
        path,
      )
    )
      return;
    if (!/\.(?:png|jpe?g|webp|avif|gif)$/i.test(path)) return;
    url.hash = '';
    return url.href;
  } catch {
    return;
  }
}

export function noticeImage(
  record: any,
  id: string,
  html = '',
): string | undefined {
  if (String(record?.id) !== id) return;
  const base = 'https://www.grants.gov/search-results-detail/' + id;
  const s = record.synopsis || record.forecast || {};
  for (const entry of [record, s]) {
    for (const key of [
      'thumbnailUrl',
      'thumbnailURL',
      'thumbnail',
      'imageUrl',
      'imageURL',
      'opportunityImageUrl',
      'coverImageUrl',
      'image',
    ]) {
      const url = approved(entry[key]?.url ?? entry[key], base);
      if (url) return url;
    }
  }
  let image: string | undefined;
  // Inline imagery belongs to the actual abstract. Ignore the surrounding site shell.
  new Parser({
    onopentag(name, a) {
      if (
        name === 'img' &&
        !image &&
        (!a.width || Number(a.width) >= 120) &&
        (!a.height || Number(a.height) >= 80) &&
        !/(logo|seal|icon)/i.test(a.alt || '')
      )
        image = approved(a.src, base);
    },
  }).end(
    String(s.synopsisDesc || s.forecastDesc || s.description || '').slice(
      0,
      60000,
    ),
  );
  if (image) return image;
  const tags = new Map<string, string>();
  new Parser({
    onopentag(name, a) {
      if (name === 'meta' && a.content)
        tags.set((a.property || a.name || '').toLowerCase(), a.content);
    },
  }).end(html.slice(0, 120000));
  const title = tags.get('og:title') || tags.get('twitter:title') || '';
  const correct =
    !!record.opportunityTitle &&
    title.toLowerCase().includes(record.opportunityTitle.toLowerCase());
  for (const key of [
    'og:image:secure_url',
    'og:image',
    'twitter:image',
    'twitter:image:src',
  ]) {
    const url = approved(tags.get(key), base);
    if (
      url &&
      (correct || new URL(url).pathname.split(/[^a-z0-9]+/i).includes(id))
    )
      return url;
  }
}

export async function postingImage(record: unknown, id: string) {
  const direct = noticeImage(record, id);
  if (direct) return direct;
  try {
    const res = await fetch(
      'https://www.grants.gov/search-results-detail/' + id,
      { redirect: 'error', signal: AbortSignal.timeout(2400) },
    );
    if (res.ok && res.headers.get('content-type')?.includes('text/html'))
      return noticeImage(record, id, await res.text());
  } catch {
    /* Media failure cannot hide the notice. */
  }
}
