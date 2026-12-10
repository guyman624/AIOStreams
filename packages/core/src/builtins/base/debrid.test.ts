import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
// Use the normal core entry point to initialise the builtins' dependency graph.
import '../../index.js';
import { BaseDebridAddon, type SearchMetadata } from './debrid.js';
import type { ParsedId } from '../../utils/id-parser.js';
import StreamParser from '../../parser/streams.js';
import type { Stream, ParsedStream } from '../../db/schemas.js';
import type {
  TorrentWithSelectedFile,
  NZBWithSelectedFile,
} from '../../debrid/utils.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { initDb } from '../../db/index.js';
import { initialiseConfig } from '../../config/index.js';

// buildQueries reads runtime config (title limits, language filtering), which
// needs the settings store initialised; it loads defaults from a throwaway DB.
const testDbPath = path.join(
  os.tmpdir(),
  `aiostreams-debrid-test-${process.pid}.db`
);

before(async () => {
  await initDb(`sqlite://${testDbPath}`);
  await initialiseConfig();
});

after(async () => {
  for (const suffix of ['', '-wal', '-shm']) {
    await fs.rm(testDbPath + suffix, { force: true });
  }
});

type SelectedFile = TorrentWithSelectedFile | NZBWithSelectedFile;

// Exercise stream creation and parsing without starting addon searches.
const addon = Object.assign(Object.create(BaseDebridAddon.prototype), {
  name: 'Test',
  userData: {},
}) as {
  _createStream: (
    result: SelectedFile,
    metadataId: string,
    encryptedStoreAuths: {}
  ) => Stream;
};
const parser = Object.create(StreamParser.prototype) as {
  getSeeders: (stream: Stream, parsed: ParsedStream) => number | undefined;
};

function makeTorrent(): TorrentWithSelectedFile {
  return {
    type: 'torrent',
    title: 'Test.1080p.WEB-DL',
    hash: '0'.repeat(40),
    sources: [],
    size: 1024,
    file: { index: 0, name: 'Test.1080p.WEB-DL.mkv', size: 1024 },
  };
}

function assertSeeders(result: SelectedFile, expected: number | undefined) {
  const stream = addon._createStream(result, 'tt0000001', {});
  assert.equal(parser.getSeeders(stream, {} as ParsedStream), expected);
  if (expected === undefined) {
    assert.doesNotMatch(stream.description ?? '', /👤/u);
  } else {
    assert.ok(stream.description?.includes(`👤 ${expected}`));
  }
}

describe('BaseDebridAddon seeder metadata', () => {
  it('preserves an explicitly reported zero through stream parsing', () => {
    assertSeeders({ ...makeTorrent(), seeders: 0 }, 0);
  });

  it('preserves a positive seeder count through stream parsing', () => {
    assertSeeders({ ...makeTorrent(), seeders: 42 }, 42);
  });

  it('does not invent a zero when the seeder property is absent', () => {
    assertSeeders(makeTorrent(), undefined);
  });

  it('omits an explicitly undefined seeder count', () => {
    assertSeeders({ ...makeTorrent(), seeders: undefined }, undefined);
  });

  it('does not add seeder metadata to a Usenet result without it', () => {
    assertSeeders(
      {
        type: 'usenet',
        title: 'Test.1080p.WEB-DL',
        hash: '0'.repeat(40),
        nzb: 'https://example.com/test.nzb',
        size: 1024,
        file: { index: 0, name: 'Test.1080p.WEB-DL.mkv', size: 1024 },
      },
      undefined
    );
  });
});

const queryBuilder = Object.create(BaseDebridAddon.prototype) as {
  buildQueries: (
    parsedId: ParsedId,
    metadata: SearchMetadata,
    options?: { titleLanguages?: string[] }
  ) => string[];
};

function makeSeriesParsedId(): ParsedId {
  return {
    type: 'imdb',
    value: 'tt1234567',
    fullId: 'imdb:tt1234567:s1e1',
    externalType: 'imdb',
    mediaType: 'series',
    season: '1',
    episode: '1',
    generator: () => '',
  };
}

describe('BaseDebridAddon anime romaji search titles', () => {
  it('includes the romaji title alongside the primary title for anime', () => {
    const queries = queryBuilder.buildQueries(makeSeriesParsedId(), {
      primaryTitle: "Frieren: Beyond Journey's End",
      titles: ["Frieren: Beyond Journey's End"],
      titlesWithLang: [{ title: "Frieren: Beyond Journey's End" }],
      isAnime: true,
      romajiTitle: 'Sousou no Frieren',
    });
    assert.ok(
      queries.some((q) => q.includes('Beyond Journey') && q.includes('S01')),
      `primary title missing from queries: ${queries.join(', ')}`
    );
    assert.ok(
      queries.some(
        (q) =>
          q.toLowerCase().includes('sousou no frieren') && q.includes('S01')
      ),
      `romaji title missing from queries: ${queries.join(', ')}`
    );
  });

  it('leaves non-anime queries untouched', () => {
    const queries = queryBuilder.buildQueries(makeSeriesParsedId(), {
      primaryTitle: 'Breaking Bad',
      titles: ['Breaking Bad'],
      isAnime: false,
      romajiTitle: 'Bureikingu Baddo',
    });
    assert.ok(!queries.some((q) => q.toLowerCase().includes('bureikingu')));
    assert.ok(queries.some((q) => q.includes('Breaking Bad')));
  });

  it('does not duplicate a romaji title equal to the primary title', () => {
    const queries = queryBuilder.buildQueries(makeSeriesParsedId(), {
      primaryTitle: 'Naruto',
      titles: ['Naruto'],
      isAnime: true,
      romajiTitle: 'Naruto',
    });
    const seasonQueries = queries.filter((q) => q === 'Naruto S01');
    assert.equal(seasonQueries.length, 1);
  });
});
