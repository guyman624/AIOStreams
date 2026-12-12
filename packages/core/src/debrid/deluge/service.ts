import path from 'node:path';
import {
  appConfig,
  constants,
  createLogger,
  ServiceId,
} from '../../utils/index.js';
import {
  type DebridDownload,
  type DebridServiceConfig,
  type PlaybackInfo,
  type TorrentDebridService,
} from '../base.js';
import {
  parseFileNames,
  selectableFileNames,
  selectFileInTorrentOrNZB,
  type Torrent,
} from '../utils.js';
import { fileToAdd, readTorrentFile } from '../../torrent/metainfo/index.js';
import { engineStreamPath } from '../../engine/urls.js';
import {
  type DelugeCredential,
  type DelugeFile,
  type DelugeTorrentStatus,
  DelugeClient,
  failure,
  parseDelugeCredential,
} from './client.js';
import { encodeDelugeStreamToken } from './tokens.js';

const logger = createLogger('debrid:deluge');

/** How long one look at a client serves the checks after it. */
const SNAPSHOT_FOR = 10_000;
const RESOLVE_WITHIN = 20_000;
const POLL = 1_000;

/** Deluge drops file priorities set while a torrent is still checking (or
 *  moving), so a set made in one of those states is repeated once it settles. */
const CHECKING = new Set([
  'Checking',
  'CheckingResumeData',
  'Allocating',
  'Moving',
]);
const STICK_WITHIN = 10 * 60_000;

/**
 * The torrents this process added. Deluge has no tags to tell them apart by,
 * so the mark lives here; a restart forgets it, which only makes deluge leave
 * a torrent more alone, never more aggressive.
 */
const ours = new Set<string>();

interface Seen {
  at: number;
  torrent: DelugeTorrentStatus | null;
  files?: DelugeFile[];
}

const seen = new Map<string, Map<string, Seen>>();

function seenFor(key: string): Map<string, Seen> {
  let map = seen.get(key);
  if (!map) {
    map = new Map();
    seen.set(key, map);
  }
  return map;
}

function toDownload(
  hash: string,
  torrent: DelugeTorrentStatus,
  files: DelugeFile[] | undefined
): DebridDownload {
  return {
    id: hash,
    hash,
    name: torrent.name,
    size: torrent.total_size,
    private: torrent.private,
    addedAt: new Date((torrent.time_added ?? 0) * 1000).toISOString(),
    // Deluge has no metadata state of its own: a torrent still fetching its
    // details shows no files yet.
    status:
      torrent.state === 'Error'
        ? 'failed'
        : (torrent.num_files ?? 0) === 0
          ? 'downloading'
          : 'cached',
    library: true,
    seeders: torrent.num_seeds,
    files: files?.map((f) => ({
      id: f.index,
      index: f.index,
      name: path.posix.basename(f.path),
      path: f.path,
      size: f.size,
      complete:
        (torrent.file_progress?.[f.index] ?? torrent.progress ?? 0) >= 1,
    })),
  };
}

function magnetOf(info: PlaybackInfo & { type: 'torrent' }): string {
  const params = [`xt=urn:btih:${info.hash}`];
  if (info.title) params.push(`dn=${encodeURIComponent(info.title)}`);
  for (const tracker of info.sources) {
    if (tracker.includes('://'))
      params.push(`tr=${encodeURIComponent(tracker)}`);
  }
  return `magnet:?${params.join('&')}`;
}

/**
 * A user's own Deluge as a service: a torrent plays from its files while it
 * downloads there, and stays there to seed under Deluge's own rules. Only a
 * play adds one, so failover, preloading and precaching pass it by.
 */
export class DelugeService implements TorrentDebridService {
  readonly serviceName: ServiceId = constants.DELUGE_SERVICE;
  readonly capabilities = { torrents: true, usenet: false };
  private readonly credential: DelugeCredential;
  private readonly client: DelugeClient;

  constructor(private readonly config: DebridServiceConfig) {
    this.credential = parseDelugeCredential(config.token);
    this.client = new DelugeClient(this.credential);
  }

  /** Cached when in the client with the matched file whole; one with errors is hidden. */
  async checkMagnets(hashes: string[]): Promise<DebridDownload[]> {
    const now = Date.now();
    const known = seenFor(this.client.key);
    for (const [hash, s] of known) {
      if (now - s.at > SNAPSHOT_FOR) known.delete(hash);
    }
    const wanted = [...new Set(hashes.map((h) => h.toLowerCase()))];
    const stale = wanted.filter((h) => !known.has(h));
    if (stale.length) {
      // One bulk read covers every wanted hash; deluge reports each torrent's
      // files with its status, so no per-hash follow-up is needed.
      const all = await this.client.allTorrents();
      for (const hash of stale) {
        const torrent = all[hash] ?? null;
        known.set(hash, { at: now, torrent, files: torrent?.files });
      }
    }
    return wanted.flatMap((hash) => {
      const s = known.get(hash);
      return s?.torrent ? [toDownload(hash, s.torrent, s.files)] : [];
    });
  }

  async resolve(
    info: PlaybackInfo,
    filename: string,
    _cacheAndPlay: boolean,
    _autoRemoveDownloads?: boolean,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    if (info.type !== 'torrent') {
      throw failure(400, 'BAD_REQUEST', 'Deluge only plays torrents');
    }
    const hash = info.hash.toLowerCase();
    const until = Date.now() + RESOLVE_WITHIN;
    let torrent = await this.client.torrentStatus(hash);
    if (!torrent.state) {
      try {
        await this.add({ ...info, hash });
      } catch (err) {
        // A play that raced another can find the torrent already in the session.
        torrent = await this.client.torrentStatus(hash);
        if (!torrent.state) throw err;
      }
      torrent = await this.waitFor(hash, () => true, until, signal);
    }
    if (torrent.state === 'Error') {
      throw failure(
        502,
        'BAD_GATEWAY',
        `Deluge reports Error${torrent.message ? `: ${torrent.message}` : ''}`
      );
    }
    torrent = await this.waitFor(
      hash,
      (t) => (t.num_files ?? 0) > 0,
      until,
      signal
    );
    const files = torrent.files ?? [];
    const file = await this.choose(hash, torrent, files, info, filename);
    await this.prioritise(hash, torrent, files, file);
    seenFor(this.client.key).delete(hash);
    const name = path.posix.basename(file.path);
    const token = encodeDelugeStreamToken({
      credential: this.config.token,
      hash,
      fileIndex: file.index,
      filename: name,
      private: torrent.private ?? info.private,
      sources: info.sources.length ? info.sources : undefined,
    });
    logger.debug({ hash, file: file.path }, 'minted deluge stream url');
    return appConfig.bootstrap.baseUrl + engineStreamPath(token, name);
  }

  private async add(info: PlaybackInfo & { type: 'torrent' }): Promise<void> {
    const file = await fileToAdd(info, false);
    if (file) {
      logger.debug(
        {
          hash: info.hash,
          title: info.title,
          indexer: info.indexer,
          bytes: file.length,
        },
        'adding torrent from .torrent file'
      );
      const id = await this.client.addTorrentFile(
        `${info.title ?? info.hash}.torrent`,
        file
      );
      ours.add((id ?? info.hash).toLowerCase());
    } else if (info.private) {
      logger.debug(
        { hash: info.hash, title: info.title, indexer: info.indexer },
        'no .torrent for private torrent, refusing magnet'
      );
      throw failure(
        400,
        'STORE_MAGNET_INVALID',
        "a private torrent can't be added without its .torrent"
      );
    } else {
      logger.debug(
        {
          hash: info.hash,
          title: info.title,
          indexer: info.indexer,
          private: info.private,
          hasDownloadUrl: !!info.downloadUrl,
        },
        'adding torrent via magnet'
      );
      ours.add(
        (await this.client.addTorrentMagnet(magnetOf(info))).toLowerCase()
      );
    }
  }

  /** Waits for deluge to settle on a torrent that satisfies ready(). */
  private async waitFor(
    hash: string,
    ready: (torrent: DelugeTorrentStatus) => boolean,
    until: number,
    signal?: AbortSignal
  ): Promise<DelugeTorrentStatus> {
    for (;;) {
      const torrent = await this.client.torrentStatus(hash);
      if (torrent.state && ready(torrent)) return torrent;
      if (Date.now() + POLL > until) {
        throw failure(
          504,
          'TIMEOUT',
          torrent.state
            ? "Deluge didn't get the torrent's details in time"
            : "Deluge didn't add the torrent"
        );
      }
      signal?.throwIfAborted();
      await new Promise((r) => setTimeout(r, POLL));
    }
  }

  private async choose(
    hash: string,
    torrent: DelugeTorrentStatus,
    files: DelugeFile[],
    info: PlaybackInfo & { type: 'torrent' },
    filename: string
  ): Promise<DelugeFile> {
    const named =
      info.fileIndex !== undefined
        ? files.find((f) => f.index === info.fileIndex)
        : undefined;
    if (named) return named;
    const download = toDownload(hash, torrent, files);
    const asTorrent: Torrent = {
      type: 'torrent',
      title: torrent.name ?? '',
      hash,
      size: torrent.total_size ?? files.reduce((sum, f) => sum + f.size, 0),
      sources: info.sources,
      private: torrent.private,
    };
    const selected = await selectFileInTorrentOrNZB(
      asTorrent,
      download,
      await parseFileNames(
        selectableFileNames(torrent.name ?? '', download.files!)
      ),
      info.metadata,
      { chosenFilename: info.filename ?? filename, chosenIndex: info.index }
    );
    const file = files.find((f) => f.index === selected?.index);
    if (!file) {
      throw failure(400, 'NO_MATCHING_FILE', 'no matching file in the torrent');
    }
    return file;
  }

  /**
   * Torrents AIOStreams added get the played file first, and with only the
   * played file wanted, unfinished normal files nobody raised are skipped.
   * One the user added is left alone, but for a skipped file being played.
   */
  private async prioritise(
    hash: string,
    torrent: DelugeTorrentStatus,
    files: DelugeFile[],
    file: DelugeFile
  ): Promise<void> {
    const current = torrent.file_priorities ?? [];
    const at = (index: number) => current[index] ?? 1;
    if (!ours.has(hash)) {
      // Only an explicitly skipped file gets unskipped; anything else is the
      // user's choice, and an empty list means nothing is skipped.
      if (current[file.index] === 0) {
        const priorities = files.map((f) =>
          f.index === file.index ? 1 : at(f.index)
        );
        await this.client.setFilePriorities(hash, priorities);
        this.stick(hash, priorities, torrent.state);
      }
      return;
    }
    const priorities = files.map((f) => {
      if (f.index === file.index) return 7;
      if (!this.credential.skipOtherFiles) return at(f.index);
      const done =
        (torrent.file_progress?.[f.index] ?? torrent.progress ?? 0) >= 1;
      return at(f.index) === 1 && !done ? 0 : at(f.index);
    });
    if (priorities.some((p, i) => p !== at(files[i].index))) {
      await this.client.setFilePriorities(hash, priorities);
    }
    this.stick(hash, priorities, torrent.state);
    if (torrent.state === 'Paused') await this.client.resume(hash);
  }

  /** Repeats a priority set once deluge stops checking the torrent, which
   *  drops anything set while it was still checking. */
  private stick(
    hash: string,
    priorities: number[],
    state: string | undefined
  ): void {
    if (!state || !CHECKING.has(state)) return;
    void this.restick(hash, priorities);
  }

  private async restick(hash: string, priorities: number[]): Promise<void> {
    const until = Date.now() + STICK_WITHIN;
    for (;;) {
      await new Promise((r) => setTimeout(r, POLL));
      let torrent: DelugeTorrentStatus;
      try {
        torrent = await this.client.torrentStatus(hash);
      } catch {
        return; // deluge went away; nothing to re-apply to
      }
      if (!torrent.state) return; // torrent removed
      if (!CHECKING.has(torrent.state)) {
        try {
          await this.client.setFilePriorities(hash, priorities);
          logger.debug({ hash }, 're-applied deluge file priorities');
        } catch (err) {
          logger.debug({ hash, err }, 'deluge priority re-apply failed');
        }
        return;
      }
      if (Date.now() + POLL > until) return; // still checking; give up
    }
  }

  async listMagnets(): Promise<DebridDownload[]> {
    const all = await this.client.allTorrents();
    return Object.entries(all).map(([hash, t]) => ({
      ...toDownload(hash, t, t.files),
      status: (t.progress ?? 0) >= 1 ? 'downloaded' : 'downloading',
    }));
  }

  async getMagnet(id: string): Promise<DebridDownload> {
    const hash = id.toLowerCase();
    const torrent = await this.client.torrentStatus(hash);
    if (!torrent.state) {
      throw failure(404, 'NOT_FOUND', 'the torrent is not in Deluge');
    }
    return toDownload(hash, torrent, torrent.files);
  }

  async addMagnet(magnet: string): Promise<DebridDownload> {
    const id = await this.client.addTorrentMagnet(magnet);
    ours.add(id.toLowerCase());
    const hash = /btih:([a-f0-9]{40})/i.exec(magnet)?.[1]?.toLowerCase();
    return { id, hash, status: 'queued' };
  }

  async addTorrent(file: Buffer, name?: string): Promise<DebridDownload> {
    const { hash } = await readTorrentFile(file);
    const id = await this.client.addTorrentFile(
      name ?? `${hash}.torrent`,
      file
    );
    if (id) ours.add(id.toLowerCase());
    return { id: id ?? hash, hash, status: 'queued' };
  }

  async generateTorrentLink(link: string): Promise<string> {
    return link;
  }

  /** Torrents stay in Deluge, which decides when seeding is done. */
  async removeMagnet(): Promise<void> {}
}
