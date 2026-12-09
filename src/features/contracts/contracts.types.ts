import type { IdType } from './contracts.tax-id';

export const PARTY_ROLES = ['contractor', 'client', 'witness'] as const;
export type PartyRole = (typeof PARTY_ROLES)[number];

export interface Party {
  role: PartyRole;
  name: string;
  /** The document number (any type; the name stays from when it was CPF/CNPJ only). */
  taxId: string;
  /** Absent on parties saved before types existed: see partyIdType. */
  idType?: IdType;
  /** Stable id, set by the API on save; signature areas and signers point to it. */
  id?: string;
  /** Blklight account that must sign this party's area, logged in (without "@"). */
  username?: string;
  email: string;
  /** Signs only after typing a code sent to `email`. */
  emailCode?: boolean;
  address: string;
}

export interface ContractFields {
  parties: Party[];
  amountCents: number | null;
  currency: string;
  paymentTerms: string;
  startsAt: string | null;
  endsAt: string | null;
  /** Last day the client can sign through the link. */
  signBy: string | null;
}

/** What the client reads and signs; never changes after send. */
export interface ContractSnapshot {
  version: number;
  title: string;
  content: unknown;
  /** The document_styles row at send time (letterhead, footer, paper), without ids. */
  style: Record<string, unknown> | null;
  /** For the letterhead markers ({{autor}}, {{publicador}}) at send time. */
  author: { username: string; displayName: string | null };
  organization: { name: string } | null;
  fields: ContractFields;
  /** SHA-256 of canonical JSON of title, content and fields. */
  hash: string;
  sentAt: string;
  /** Parties (ids) that sign on the platform; absent on copies sent before signers existed. */
  signers?: string[];
}

export interface ContractSignature {
  version: number;
  hash: string;
  name: string;
  taxId: string;
  idType?: IdType;
  /** The signing party; absent on signatures from before signers existed. */
  partyId?: string;
  /** Set when the party typed a code sent to this (masked) address before signing. */
  emailVerified?: string;
  at: string;
  ip: string;
  userAgent: string;
}

/** A PDF of the frozen copy signed outside the platform (e.g. gov.br), attached by the owner. */
export interface ExternalSignature {
  version: number;
  hash: string;
  fileId: string;
  fileName: string;
  digitallySigned: boolean;
  at: string;
}

export const CONTRACT_EVENT_TYPES = [
  'sent',
  'viewed',
  'signed',
  'declined',
  'external_signed',
  'link_revoked',
  'link_regenerated',
  'sealed',
] as const;
export type ContractEventType = (typeof CONTRACT_EVENT_TYPES)[number];

export interface ContractEvent {
  type: ContractEventType;
  at: string;
  detail?: string;
}

/** What a seal signs: how one version was signed, readable by anyone with the code. */
export interface SealRecord {
  v: 1;
  code: string;
  /** "platform": every signer signed here; "external": the owner attached a PDF signed outside. */
  kind: 'platform' | 'external';
  contract: { title: string; version: number; hash: string; sentAt: string };
  author: string;
  organization: string | null;
  /** `emailVerified`: the masked address a code was confirmed at, when the party used one. */
  signers: { role: PartyRole; party: string; name: string; document: string; idType: IdType; at: string; emailVerified?: string }[];
  /** SHA-256 of the attached PDF's bytes, so the file itself can be checked. */
  external: { fileName: string; sha256: string; digitallySigned: boolean } | null;
  sealedAt: string;
}

export interface ContractSeal {
  code: string;
  version: number;
  kind: SealRecord['kind'];
  at: string;
}

export interface ContractData {
  fields: ContractFields;
  snapshot: ContractSnapshot | null;
  signatures: ContractSignature[];
  external: ExternalSignature[];
  declineReason: string | null;
  viewedAt: string | null;
  events: ContractEvent[];
  /** Seals of signed versions, newest last; absent on contracts from before seals. */
  seals?: ContractSeal[];
}

export const CONTRACT_STATUSES = ['draft', 'sent', 'signed', 'declined'] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];

/** A party that signs on the platform, as its author sees it. */
export interface ContractSigner {
  partyId: string;
  /** Link for this party; null after revoke. */
  token: string | null;
  /** Account that must sign, when the party is tied to one. */
  username: string | null;
  signedAt: string | null;
}

export interface Contract extends ContractData {
  documentId: string;
  title: string;
  organizationId: string | null;
  status: ContractStatus;
  publicToken: string | null;
  version: number;
  updatedAt: string | null;
  /** Sent and past signBy without a signature. */
  expired: boolean;
  /** The document or fields changed after the frozen copy. */
  outdated: boolean;
  /** Platform signatures of the current version over the signers it expects. */
  progress: { signed: number; total: number };
  signers: ContractSigner[];
  /** Whether parties can be asked to confirm a code by email (the email feature is on). */
  emailCodeAvailable: boolean;
}

export type PublicSignature = Pick<ContractSignature, 'name' | 'taxId' | 'idType' | 'at' | 'hash' | 'version' | 'partyId'>;

/** What a link shows: the frozen copy, who signed it, and who the link signs for. */
export interface PublicContract {
  status: ContractStatus;
  expired: boolean;
  snapshot: ContractSnapshot;
  /** Latest signature of this version (any party): kept for invoices and older copies. */
  signature: PublicSignature | null;
  /** This version's signature per signing party. */
  signatures: { partyId: string; signature: PublicSignature | null }[];
  /** The party this link signs for; null on the contract's view-only link. */
  /** `email`: masked address the code goes to, when this party signs with a code. */
  me: { partyId: string; username: string | null; email: string | null } | null;
  external: Pick<ExternalSignature, 'at' | 'hash' | 'version'> | null;
  /** This version's seal, once every signer signed (or a signed PDF was attached). */
  seal: ContractSeal | null;
}

/** A seal as /verificar shows it: the record, its signature, and whether it checks out. */
export interface PublicSeal {
  record: SealRecord;
  keyId: string;
  signature: string;
  valid: boolean;
  /** RFC 3161 timestamp over the record; null while pending or with no TSA. */
  timestamp: { tsa: string; at: string; token: string } | null;
}

/** A contract waiting for the caller's signature (the "Para assinar" tab). */
export interface ContractToSign {
  token: string;
  title: string;
  partyId: string;
  role: PartyRole;
  sentAt: string;
  author: { username: string; displayName: string | null };
}
