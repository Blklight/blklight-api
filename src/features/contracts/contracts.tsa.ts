import { createHash, randomBytes } from 'node:crypto';
import { env } from '../../config/env';

/**
 * RFC 3161 timestamps from a public TSA (DigiCert's free one by default). The request is
 * small enough to build by hand; the reply is checked for the imprint we sent
 * and its genTime read. The TSA's own signature is checked outside, with
 * `openssl ts -verify` and the TSA's certificates: the token is kept whole.
 */

const SHA256_OID = Buffer.from('0609608648016503040201', 'hex');

function tlv(tag: number, body: Buffer): Buffer {
  const len = body.length;
  const head =
    len < 0x80 ? Buffer.from([tag, len])
    : len < 0x100 ? Buffer.from([tag, 0x81, len])
    : Buffer.from([tag, 0x82, len >> 8, len & 0xff]);
  return Buffer.concat([head, body]);
}

const derInt = (bytes: Buffer) => tlv(0x02, bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);

/** TimeStampReq { version 1, messageImprint (SHA-256), nonce, certReq TRUE }. */
export function timestampRequest(digest: Buffer, nonce: Buffer = randomBytes(8)): Buffer {
  const algorithm = tlv(0x30, Buffer.concat([SHA256_OID, Buffer.from([0x05, 0x00])]));
  const imprint = tlv(0x30, Buffer.concat([algorithm, tlv(0x04, digest)]));
  return tlv(0x30, Buffer.concat([derInt(Buffer.from([1])), imprint, derInt(nonce), Buffer.from([0x01, 0x01, 0xff])]));
}

interface Node {
  tag: number;
  body: Buffer;
  /** The whole TLV, header included. */
  raw: Buffer;
}

function read(buf: Buffer, at = 0): Node & { end: number } {
  if (at + 2 > buf.length) throw new Error('Truncated DER');
  const tag = buf[at]!;
  let len = buf[at + 1]!;
  let start = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 4) throw new Error('Unsupported DER length');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[start + i]!;
    start += n;
  }
  const end = start + len;
  if (end > buf.length) throw new Error('Truncated DER');
  return { tag, body: buf.subarray(start, end), raw: buf.subarray(at, end), end };
}

function children(node: Node): Node[] {
  const out: Node[] = [];
  for (let at = 0; at < node.body.length; ) {
    const child = read(node.body, at);
    out.push(child);
    at = child.end;
  }
  return out;
}

function want(node: Node | undefined, tag: number): Node {
  if (!node || node.tag !== tag) throw new Error(`Unexpected DER tag ${node?.tag} (wanted ${tag})`);
  return node;
}

/**
 * Reads a TimeStampResp: status granted, the imprint is `digest`, and genTime.
 * Returns the token (ContentInfo DER) to keep. Throws on anything else.
 */
export function parseTimestampReply(reply: Buffer, digest: Buffer): { at: string; token: Buffer } {
  const [statusInfo, token] = children(want(read(reply), 0x30));
  const status = want(children(want(statusInfo, 0x30))[0], 0x02).body;
  const code = status.readUIntBE(0, status.length);
  if (code > 1) throw new Error(`TSA refused the request (status ${code})`);
  const contentInfo = want(token, 0x30);
  const signedData = want(children(want(children(contentInfo)[1], 0xa0))[0], 0x30);
  const encap = want(children(signedData)[2], 0x30);
  const tstInfo = want(children(want(children(encap)[1], 0xa0))[0], 0x04).body;
  const [, , imprint, , genTime] = children(want(read(tstInfo), 0x30));
  if (!want(children(want(imprint, 0x30))[1], 0x04).body.equals(digest)) throw new Error('TSA stamped a different hash');
  const t = want(genTime, 0x18).body.toString('ascii');
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\.\d+)?Z$/.exec(t);
  if (!m) throw new Error(`Unexpected genTime ${t}`);
  const at = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ?? ''}Z`).toISOString();
  return { at, token: Buffer.from(contentInfo.raw) };
}

export interface Timestamp {
  /** TSA URL that stamped it. */
  tsa: string;
  /** genTime from the token. */
  at: string;
  /** TimeStampToken (CMS ContentInfo DER), base64: `openssl ts -verify` checks it. */
  token: string;
}

/** Stamps `data`'s SHA-256; null when no TSA is configured. Throws on network or TSA errors. */
export async function stamp(data: Buffer | string): Promise<Timestamp | null> {
  const tsa = env.CONTRACT_TSA_URL;
  if (!tsa) return null;
  const digest = createHash('sha256').update(data).digest();
  const res = await fetch(tsa, {
    method: 'POST',
    headers: { 'content-type': 'application/timestamp-query' },
    body: timestampRequest(digest),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`TSA answered ${res.status}`);
  const { at, token } = parseTimestampReply(Buffer.from(await res.arrayBuffer()), digest);
  return { tsa, at, token: token.toString('base64') };
}
