// HLS replays with fragmented MP4 segments (Browserbase): the init segment followed by the media segments,
// in playlist order, is itself a playable fragmented MP4 file. imge stores that file and never the signed URLs.

export type Playlist = { init: string | null; segments: string[]; durationMs: number };

export function parsePlaylist(text: string, base: string): Playlist {
  if (!text.startsWith('#EXTM3U')) throw new Error('Not an HLS playlist');
  const resolve = (uri: string) => new URL(uri, base).toString();
  let init: string | null = null, durationMs = 0;
  const segments: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP:')) init = resolve(/URI="([^"]+)"/.exec(line)?.[1] || '');
    else if (line.startsWith('#EXTINF:')) durationMs += Math.round(parseFloat(line.slice(8)) * 1000);
    else if (line.startsWith('#EXT-X-STREAM-INF')) throw new Error('Master playlists are not supported; pass a media playlist');
    else if (!line.startsWith('#')) segments.push(resolve(line));
  }
  return { init, segments, durationMs };
}

export async function downloadFmp4(playlist: Playlist, fetcher: (url: string) => Promise<Buffer> = fetchBytes): Promise<Buffer> {
  if (!playlist.init) throw new Error('The playlist has no EXT-X-MAP init segment: segments are not fragmented MP4');
  const parts = [await fetcher(playlist.init)];
  for (const segment of playlist.segments) parts.push(await fetcher(segment));
  return Buffer.concat(parts);
}

async function fetchBytes(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Segment download failed with HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}
