import { DebridError } from '../base.js';
import { toUrlSafeBase64 } from '../../utils/index.js';
import { DelugeClient } from './client.js';

export { DelugeService } from './service.js';
export { openDelugeFile, openDelugeStream } from './stream.js';

export function encodeDelugeCredential(
  creds: Record<string, string | boolean | undefined>
): string {
  return toUrlSafeBase64(
    JSON.stringify({
      url: creds.url,
      password: creds.password ?? '',
      streamUrl: creds.streamUrl || undefined,
      skipOtherFiles:
        creds.skipOtherFiles === true || creds.skipOtherFiles === 'true',
    })
  );
}

export type DelugeTest =
  { ok: true; torrents: number } | { ok: false; error: string };

export async function testDeluge(input: {
  url: string;
  password: string;
}): Promise<DelugeTest> {
  try {
    const client = new DelugeClient({
      url: input.url,
      password: input.password,
    });
    const torrents = await client.connected();
    return { ok: true, torrents };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof DebridError
          ? err.message
          : "Couldn't reach Deluge at that address",
    };
  }
}
