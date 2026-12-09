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
  email: string;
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
}

export interface ContractSignature {
  version: number;
  hash: string;
  name: string;
  taxId: string;
  idType?: IdType;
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
] as const;
export type ContractEventType = (typeof CONTRACT_EVENT_TYPES)[number];

export interface ContractEvent {
  type: ContractEventType;
  at: string;
  detail?: string;
}

export interface ContractData {
  fields: ContractFields;
  snapshot: ContractSnapshot | null;
  signatures: ContractSignature[];
  external: ExternalSignature[];
  declineReason: string | null;
  viewedAt: string | null;
  events: ContractEvent[];
}

export const CONTRACT_STATUSES = ['draft', 'sent', 'signed', 'declined'] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];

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
}

/** The client's view through the link: only the frozen copy and its signature. */
export interface PublicContract {
  status: ContractStatus;
  expired: boolean;
  snapshot: ContractSnapshot;
  signature: Pick<ContractSignature, 'name' | 'taxId' | 'idType' | 'at' | 'hash' | 'version'> | null;
  external: Pick<ExternalSignature, 'at' | 'hash' | 'version'> | null;
}
