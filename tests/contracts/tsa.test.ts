import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseTimestampReply, timestampRequest } from '../../src/features/contracts/contracts.tsa';

// A real DigiCert reply to a request for SHA-256("blklight-tsa-fixture").
const reply = readFileSync(resolve(__dirname, 'fixtures/tsa-reply.der'));
const digest = createHash('sha256').update('blklight-tsa-fixture').digest();

describe('RFC 3161 timestamps', () => {
  it('builds the same request as `openssl ts -query -sha256 -cert -no_nonce`', () => {
    const openssl =
      '3039020101303130' + '0d06096086480165030402010500' + '0420' + digest.toString('hex') + '0101ff';
    const withoutNonce = timestampRequest(digest, Buffer.alloc(0)).toString('hex').replace(/02000101ff$/, '0101ff');
    expect(withoutNonce.replace(/^303b/, '3039')).toBe(openssl);
    expect(timestampRequest(digest, Buffer.from([0x80])).toString('hex')).toContain('0202008001');
  });

  it('reads genTime and the token from a granted reply for our hash', () => {
    const { at, token } = parseTimestampReply(reply, digest);
    expect(at).toBe('2026-12-09T14:35:35.000Z');
    expect(token[0]).toBe(0x30);
    expect(reply.includes(token)).toBe(true);
  });

  it('rejects a reply for another hash, or a broken one', () => {
    expect(() => parseTimestampReply(reply, createHash('sha256').update('other').digest())).toThrow('different hash');
    expect(() => parseTimestampReply(reply.subarray(0, 100), digest)).toThrow();
    expect(() => parseTimestampReply(Buffer.from('<html>'), digest)).toThrow();
  });
});
