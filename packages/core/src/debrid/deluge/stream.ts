import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { decodeEngineStream } from '../../engine/urls.js';
import { makeRequest } from '../../utils/index.js';
import type { ByteRangeRequest, OpenedByteStream } from '../../shares/types.js';
import { failure, parseDelugeCredential, DelugeClient } from './client.js';
import type { DelugeStreamToken } from './tokens.js';

const LAST_MODIFIED = new Date(0);
/** The probe reads only the first piece; the rest comes with playback. */
const PROBE_TIMEOUT = 30_000;

function decode(token: string): DelugeStreamToken {
  const stream = decodeEngineStream(token);
  if (stream?.kind !== 'deluge') {
    throw failure(404, 'NOT_FOUND', 'invalid Deluge stream token');
  }
  return stream.token;
}

function fileUrl(token: DelugeStreamToken, base: string): string {
  return `${base}/stream/${token.hash}/${token.fileIndex}/${encodeURIComponent(
    token.filename
  )}`;
}

function rangeHeader(range: ByteRangeRequest | undefined): string | undefined {
  return range
    ? range.suffixLength !== undefined
      ? `bytes=-${range.suffixLength}`
      : `bytes=${range.start ?? 0}-${
          range.endExclusive !== undefined ? range.endExclusive - 1 : ''
        }`
    : undefined;
}

/**
 * One range of the file, through the deluge-streamer plugin's HTTP server,
 * which serves the torrent's pieces as they download.
 */
export async function openDelugeStream(opts: {
  token: string;
  range?: ByteRangeRequest;
  head: boolean;
  signal: AbortSignal;
}): Promise<OpenedByteStream> {
  const decoded = decode(opts.token);
  const credential = parseDelugeCredential(decoded.credential);
  const base = await new DelugeClient(credential).streamBase();
  const range = rangeHeader(opts.range);
  const res = await makeRequest(fileUrl(decoded, base), {
    method: opts.head ? 'HEAD' : 'GET',
    timeout: 0,
    signal: opts.signal,
    ignoreRecursion: true,
    headers: range ? { Range: range } : {},
  });
  const opened = {
    filename: decoded.filename,
    etag: `"${decoded.hash}-${decoded.fileIndex}"`,
    lastModified: LAST_MODIFIED,
  };
  if (res.status === 416) {
    await res.body?.cancel().catch(() => undefined);
    const size = Number(
      /\/(\d+)$/.exec(String(res.headers.get('content-range')))?.[1] ?? 0
    );
    return {
      ...opened,
      stream: Readable.from([]),
      size,
      start: size,
      end: size,
    };
  }
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    throw failure(
      404,
      'NOT_FOUND',
      'the torrent or file is no longer in Deluge'
    );
  }
  if (res.status >= 400) {
    await res.body?.cancel().catch(() => undefined);
    throw failure(502, 'BAD_GATEWAY', `the streamer answered ${res.status}`);
  }
  const part = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
    String(res.headers.get('content-range'))
  );
  const length = Number(res.headers.get('content-length') ?? 0);
  const [start, end, size] = part
    ? [Number(part[1]), Number(part[2]) + 1, Number(part[3])]
    : [0, length, length];
  return {
    ...opened,
    // HEAD answers carry no body; undici hands back null for those.
    stream: res.body
      ? Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>)
      : Readable.from([]),
    size,
    start,
    end,
  };
}

/** A whole-file view for the media-info probe, over the same HTTP server. */
export async function openDelugeFile(decoded: DelugeStreamToken): Promise<{
  size: number;
  open(start: number, end: number, signal: AbortSignal): Promise<Readable>;
}> {
  const credential = parseDelugeCredential(decoded.credential);
  const base = await new DelugeClient(credential).streamBase();
  const url = fileUrl(decoded, base);
  const head = await makeRequest(url, {
    method: 'HEAD',
    timeout: PROBE_TIMEOUT,
    ignoreRecursion: true,
  });
  await head.body?.cancel().catch(() => undefined);
  if (head.status === 404) {
    throw failure(
      404,
      'NOT_FOUND',
      'the torrent or file is no longer in Deluge'
    );
  }
  if (head.status >= 400) {
    throw failure(502, 'BAD_GATEWAY', `the streamer answered ${head.status}`);
  }
  return {
    size: Number(head.headers.get('content-length') ?? 0),
    open: async (start, end, signal) => {
      const res = await makeRequest(url, {
        method: 'GET',
        timeout: 0,
        signal,
        ignoreRecursion: true,
        headers: { Range: `bytes=${start}-${end - 1}` },
      });
      if (res.status >= 400) {
        await res.body?.cancel().catch(() => undefined);
        throw failure(
          502,
          'BAD_GATEWAY',
          `the streamer answered ${res.status}`
        );
      }
      return Readable.fromWeb(
        res.body as unknown as WebReadableStream<Uint8Array>
      );
    },
  };
}
