import { encryptString } from '../../utils/index.js';

/** Encrypted into a stream URL, so a client can neither read nor change it. */
export interface DelugeStreamToken {
  credential: string;
  hash: string;
  /** Its place in the torrent's file list. */
  fileIndex: number;
  filename: string;
  private?: boolean;
  /** Tracker URLs. */
  sources?: string[];
}

export function encodeDelugeStreamToken(token: DelugeStreamToken): string {
  const enc = encryptString(JSON.stringify({ kind: 'deluge', ...token }));
  if (!enc.success) {
    throw new Error('failed to encrypt Deluge stream token');
  }
  return enc.data;
}
