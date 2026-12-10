import { z } from 'zod';
import { DebridError } from '../base.js';
import {
  fromUrlSafeBase64,
  getSimpleTextHash,
  makeRequest,
} from '../../utils/index.js';

const CredentialSchema = z.object({
  url: z.url(),
  password: z.string(),
  /**
   * The deluge-streamer base URL, token segment included, exactly as the
   * plugin's `public_url` reports it. Empty lets the client derive it from
   * the daemon.
   */
  streamUrl: z.string().optional(),
  skipOtherFiles: z
    .union([z.boolean(), z.string()])
    .transform((v) => v === true || v === 'true')
    .optional(),
});

export type DelugeCredential = z.infer<typeof CredentialSchema>;

export function parseDelugeCredential(token: string): DelugeCredential {
  try {
    return CredentialSchema.parse(JSON.parse(fromUrlSafeBase64(token)));
  } catch {
    throw failure(
      400,
      'BAD_REQUEST',
      'the Deluge credential needs a URL and password'
    );
  }
}

export function failure(
  statusCode: number,
  code: DebridError['code'],
  message: string
): DebridError {
  return new DebridError(message, {
    statusCode,
    statusText: message,
    code,
    headers: {},
    body: null,
    type: 'api_error',
  });
}

function reach(request: Promise<Response>): Promise<Response> {
  return request.catch((err) => {
    throw err instanceof DebridError
      ? err
      : failure(502, 'BAD_GATEWAY', "Couldn't reach Deluge");
  });
}

/** One file as deluge reports it, through the `files` status key. */
export interface DelugeFile {
  index: number;
  path: string;
  size: number;
  offset: number;
}

/** The slice of deluge's torrent status this integration reads. */
export interface DelugeTorrentStatus {
  name?: string;
  state?: string;
  progress?: number;
  num_files?: number;
  files?: DelugeFile[];
  total_size?: number;
  private?: boolean;
  time_added?: number;
  num_seeds?: number;
  /** Per-file completion, 0.0..1.0; empty until the metadata is there. */
  file_progress?: number[];
  message?: string;
  file_priorities?: number[];
}

export interface StreamerConfig {
  port?: number;
  bind_address?: string;
  public_url?: string;
  token?: string;
  extensions?: string[];
  readahead_mb?: number;
  cache_mb?: number;
  auto_resume?: boolean;
  listening?: boolean;
}

const STATUS_KEYS = [
  'name',
  'state',
  'progress',
  'num_files',
  'files',
  'total_size',
  'private',
  'time_added',
  'num_seeds',
  'file_progress',
  'message',
  'file_priorities',
];

/** Started right away, and fetched in order, so streaming can begin early. */
const ADD_OPTIONS = { add_paused: false, sequential_download: true };

interface Session {
  cookie?: string;
  until: number;
}

const SESSION_FOR = 30 * 60_000;
/** deluge-web refuses a few more sign-ins once one is refused. */
const REFUSED_FOR = 60_000;
const TIMEOUT = 30_000;

const sessions = new Map<string, Session>();
const signingIn = new Map<string, Promise<Session>>();
const refusedUntil = new Map<string, number>();

interface RpcReply {
  result?: unknown;
  error?: { message?: string; code?: number } | null;
  id?: number;
}

function rpcFailure(
  method: string,
  error: { message?: string; code?: number }
): DebridError {
  const message = error.message || `Deluge refused ${method}`;
  switch (error.code) {
    case 1:
      return failure(401, 'UNAUTHORIZED', message);
    case 2:
      return failure(404, 'NOT_FOUND', `Deluge has no ${method}`);
    case 3:
      return failure(400, 'BAD_REQUEST', message);
    default:
      return failure(502, 'BAD_GATEWAY', message);
  }
}

/** A user's Deluge over deluge-web's JSON API, signed in once for every caller. */
export class DelugeClient {
  readonly key: string;
  readonly base: string;

  constructor(readonly credential: DelugeCredential) {
    this.base = credential.url.replace(/\/+$/, '');
    this.key = getSimpleTextHash(`${this.base}|${credential.password}`);
  }

  private signIn(): Promise<Session> {
    if ((refusedUntil.get(this.key) ?? 0) > Date.now()) {
      return Promise.reject(
        failure(401, 'UNAUTHORIZED', 'Deluge refused the sign-in lately')
      );
    }
    let pending = signingIn.get(this.key);
    if (!pending) {
      pending = this.attemptSignIn().finally(() => signingIn.delete(this.key));
      signingIn.set(this.key, pending);
    }
    return pending;
  }

  private async attemptSignIn(): Promise<Session> {
    const res = await reach(
      makeRequest(`${this.base}/json`, {
        method: 'POST',
        timeout: TIMEOUT,
        ignoreRecursion: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'auth.login',
          params: [this.credential.password],
          id: 1,
        }),
      })
    );
    const reply = (await res.json().catch(() => null)) as RpcReply | null;
    if (!res.ok || !reply) {
      await res.body?.cancel().catch(() => {});
      throw failure(502, 'BAD_GATEWAY', `Deluge answered ${res.status}`);
    }
    // deluge-web 2.x answers with the session id as a string; 3.x answers
    // with `true` and hands the id over as a `_session_id` cookie instead.
    const result = reply.result;
    const sessionId = typeof result === 'string' ? result : null;
    if (reply.error || (result !== true && !sessionId)) {
      refusedUntil.set(this.key, Date.now() + REFUSED_FOR);
      throw failure(
        401,
        'UNAUTHORIZED',
        reply.error?.message || "Deluge didn't accept the password"
      );
    }
    // Without the `_session_id` cookie nothing after this call is
    // authenticated; the string result (2.x) doubles as the id.
    const cookie = res.headers
      .getSetCookie()
      .map((c) => /_session_id=([^;]+)/.exec(c)?.[1])
      .find(Boolean);
    const session: Session = {
      cookie: `_session_id=${cookie ?? sessionId ?? ''}`,
      until: Date.now() + SESSION_FOR,
    };
    sessions.set(this.key, session);
    refusedUntil.delete(this.key);
    return session;
  }

  private async call<T>(method: string, params: unknown[] = []): Promise<T> {
    const send = (session: Session) =>
      reach(
        makeRequest(`${this.base}/json`, {
          method: 'POST',
          timeout: TIMEOUT,
          ignoreRecursion: true,
          headers: {
            'Content-Type': 'application/json',
            ...(session.cookie ? { Cookie: session.cookie } : {}),
          },
          body: JSON.stringify({ method, params, id: 1 }),
        })
      ).then(async (res) => {
        const reply = (await res.json().catch(() => null)) as RpcReply | null;
        if (!res.ok || !reply) {
          await res.body?.cancel().catch(() => {});
          throw failure(502, 'BAD_GATEWAY', `Deluge answered ${res.status}`);
        }
        return reply;
      });
    let session = sessions.get(this.key);
    if (!session || session.until < Date.now()) session = await this.signIn();
    let reply = await send(session);
    // A session deluge-web has forgotten answers with code 1, once.
    if (reply.error?.code === 1) {
      sessions.delete(this.key);
      reply = await send(await this.signIn());
    }
    if (reply.error) throw rpcFailure(method, reply.error);
    return reply.result as T;
  }

  /** The torrent's id, or nothing if deluge could not make one. */
  async addTorrentFile(
    name: string,
    filedump: Buffer
  ): Promise<string | undefined> {
    return this.call<string | undefined>('core.add_torrent_file', [
      name,
      filedump.toString('base64'),
      ADD_OPTIONS,
    ]);
  }

  async addTorrentMagnet(uri: string): Promise<string> {
    return this.call<string>('core.add_torrent_magnet', [uri, ADD_OPTIONS]);
  }

  /** `{}` for a torrent deluge has never heard of. */
  async torrentStatus(hash: string): Promise<DelugeTorrentStatus> {
    return this.call<DelugeTorrentStatus>('web.get_torrent_status', [
      hash,
      STATUS_KEYS,
    ]);
  }

  async allTorrents(): Promise<Record<string, DelugeTorrentStatus>> {
    return this.call<Record<string, DelugeTorrentStatus>>(
      'core.get_torrents_status',
      [{}, STATUS_KEYS]
    );
  }

  /** The full priority list (0..7 per file), deluge replaces the old one. */
  async setFilePriorities(hash: string, priorities: number[]): Promise<void> {
    await this.call('core.set_torrent_options', [
      [hash],
      { file_priorities: priorities },
    ]);
  }

  async resume(hash: string): Promise<void> {
    await this.call('core.resume_torrents', [[hash]]);
  }

  async streamerConfig(): Promise<StreamerConfig> {
    return this.call<StreamerConfig>('streamer.get_config');
  }

  /**
   * The streamer base URL, token segment included, without a trailing slash.
   * A configured streamUrl is taken verbatim; otherwise it is derived from
   * the plugin's own config, appending the token only for the host:port form.
   */
  async streamBase(): Promise<string> {
    const configured = this.credential.streamUrl?.trim();
    if (configured) return configured.replace(/\/+$/, '');
    let cfg: StreamerConfig;
    try {
      cfg = await this.streamerConfig();
    } catch (err) {
      if (err instanceof DebridError && err.code === 'UNAUTHORIZED') throw err;
      throw failure(
        404,
        'NOT_FOUND',
        "the deluge-streamer plugin isn't answering; is it installed and running?"
      );
    }
    const published = cfg.public_url?.trim();
    if (published) return published.replace(/\/+$/, '');
    if (!cfg.token) {
      throw failure(
        502,
        'BAD_GATEWAY',
        'the deluge-streamer plugin reported no token'
      );
    }
    const { hostname } = new URL(this.credential.url);
    const port = typeof cfg.port === 'number' ? cfg.port : 8890;
    return `http://${hostname}:${port}/${cfg.token}`;
  }

  /** How many torrents deluge shows, for the configuration screen's test. */
  async connected(): Promise<number> {
    const all = await this.allTorrents();
    return Object.keys(all).length;
  }
}
