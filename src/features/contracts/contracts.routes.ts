import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { toJsonSchema } from '../../utils/json-schema';
import { resolveProfileIdFromUserId } from '../../utils/profile';
import * as service from './contracts.service';
import { sealPublicKeys } from './contracts.seal';
import { AppError, ValidationError } from '../../utils/errors';
import { requireAppActive } from '../platform-apps/platform-apps.service';
import { contractFieldsSchema, declineSchema, linkActionSchema, signSchema, codeRequestSchema } from './contracts.zod';

const TAGS = ['contracts'];
const AUTH = [{ bearerAuth: [] }];

type DocParams = { Params: { documentId: string } };
type TokenParams = { Params: { token: string } };

const ok = (reply: FastifyReply, data: unknown, message: string, code = 200) =>
  reply.code(code).send({ data, error: null, message });

const me = (request: FastifyRequest) => resolveProfileIdFromUserId(request.user.userId);

/** The caller's profile when a session comes along; public routes work without one. */
async function viewer(request: FastifyRequest): Promise<string | null> {
  try {
    await request.jwtVerify();
    return await me(request);
  } catch {
    return null;
  }
}

/**
 * Contracts: the sending state of contract-type documents. /contracts needs a
 * session and the document's author; /public/contracts/:token is the client's
 * link and needs only the token. Authoring is the "contracts" platform app;
 * signing (the public link and /contracts/to-sign) never needs it.
 */
export default async function contractRoutes(app: FastifyInstance) {
  // ── Public link (no session) ──
  app.get('/public/contracts/:token', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: { summary: 'Read a sent contract through its public link', tags: TAGS },
  }, async (request: FastifyRequest<TokenParams>, reply) =>
    ok(reply, await service.getPublicContract(request.params.token), 'Contract retrieved'));

  app.post('/public/contracts/:token/seen', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { summary: 'Record the first view of the public link (the author\'s own visits do not count)', tags: TAGS },
  }, async (request: FastifyRequest<TokenParams>, reply) => {
    // Optional session: the author's own visits must not count as "viewed".
    await service.markContractSeen(request.params.token, await viewer(request));
    reply.code(204).send();
  });

  app.post('/public/contracts/:token/sign', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { summary: 'Sign the frozen copy through the public link', tags: TAGS, body: toJsonSchema(signSchema) },
  }, async (request: FastifyRequest<TokenParams>, reply) => {
    const body = signSchema.parse(request.body);
    const ua = request.headers['user-agent'] ?? '';
    ok(reply, await service.signContract(request.params.token, body, await viewer(request), request.ip, ua), 'Contract signed');
  });

  app.post('/public/contracts/:token/code', {
    config: { rateLimit: { max: 3, timeWindow: '1 minute' } },
    schema: { summary: 'Email a code to the link\'s party, when it signs with one', tags: TAGS, body: toJsonSchema(codeRequestSchema) },
  }, async (request: FastifyRequest<TokenParams>, reply) =>
    ok(reply, await service.requestSignCode(request.params.token, codeRequestSchema.parse(request.body), await viewer(request)), 'Code sent'));

  app.post('/public/contracts/:token/decline', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { summary: 'Decline the contract through the public link', tags: TAGS, body: toJsonSchema(declineSchema) },
  }, async (request: FastifyRequest<TokenParams>, reply) =>
    ok(reply, await service.declineContract(request.params.token, declineSchema.parse(request.body), await viewer(request)), 'Contract declined'));

  app.get('/public/seals/:code', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: { summary: 'Verify a contract seal by its code', tags: TAGS },
  }, async (request: FastifyRequest<{ Params: { code: string } }>, reply) =>
    ok(reply, await service.getSeal(request.params.code), 'Seal retrieved'));

  app.get('/public/seal-keys', {
    schema: { summary: 'The platform\'s seal public keys (Ed25519, SPKI DER base64)', tags: TAGS },
  }, async (_request, reply) => ok(reply, sealPublicKeys(), 'Seal keys retrieved'));

  await app.register(async function signerContracts(app: FastifyInstance) {
    app.addHook('preHandler', async (request, reply) => {
      await app.authenticate(request, reply);
    });

    app.get('/contracts/to-sign', {
      schema: { summary: 'Contracts waiting for the caller\'s signature', tags: TAGS, security: AUTH },
    }, async (request, reply) => ok(reply, await service.contractsToSign(await me(request)), 'Contracts retrieved'));
  });

  await app.register(async function protectedContracts(app: FastifyInstance) {
    app.addHook('preHandler', async (request, reply) => {
      await app.authenticate(request, reply);
      // authenticate answers 401 without throwing; stop there.
      if (reply.sent) return;
      await requireAppActive(await me(request), 'contracts');
    });

    app.get('/contracts', {
      schema: { summary: 'List the caller\'s contract documents with their sending state', tags: TAGS, security: AUTH },
    }, async (request, reply) => ok(reply, await service.listContracts(await me(request)), 'Contracts retrieved'));

    app.get('/contracts/:documentId', {
      schema: { summary: 'Get the sending state of a contract document', tags: TAGS, security: AUTH },
    }, async (request: FastifyRequest<DocParams>, reply) =>
      ok(reply, await service.getContract(await me(request), request.params.documentId), 'Contract retrieved'));

    app.put('/contracts/:documentId', {
      schema: { summary: 'Save the contract fields (parties, value, dates)', tags: TAGS, security: AUTH, body: toJsonSchema(contractFieldsSchema) },
    }, async (request: FastifyRequest<DocParams>, reply) =>
      ok(reply, await service.saveFields(await me(request), request.params.documentId, contractFieldsSchema.parse(request.body)), 'Contract saved'));

    app.post('/contracts/:documentId/send', {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: { summary: 'Freeze a new version and create the public link', tags: TAGS, security: AUTH },
    }, async (request: FastifyRequest<DocParams>, reply) =>
      ok(reply, await service.sendContract(await me(request), request.params.documentId), 'Contract sent'));

    app.post('/contracts/:documentId/external', {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: { summary: 'Attach the current version signed outside (multipart PDF field "file")', tags: TAGS, security: AUTH },
    }, async (request: FastifyRequest<DocParams>, reply) => {
      if (!request.isMultipart()) throw new ValidationError('Expected multipart/form-data with a "file" field');
      let file: { fileName: string; data: Buffer };
      try {
        const part = await request.file();
        if (!part) throw new ValidationError('Missing "file" field');
        file = { fileName: part.filename, data: await part.toBuffer() };
      } catch (err) {
        if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw new AppError('FILE_TOO_LARGE', 'PDF must be at most 10 MB', 413);
        if (err instanceof AppError || (err as { statusCode?: number }).statusCode) throw err;
        throw new ValidationError('Malformed multipart body');
      }
      ok(reply, await service.attachExternalPdf(await me(request), request.params.documentId, file), 'Signed PDF attached', 201);
    });

    app.get('/contracts/:documentId/external/:fileId', {
      schema: { summary: 'Download a signed PDF attached by the author', tags: TAGS, security: AUTH },
    }, async (request: FastifyRequest<{ Params: { documentId: string; fileId: string } }>, reply) => {
      const file = await service.getExternalPdf(await me(request), request.params.documentId, request.params.fileId);
      reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
        .header('Cache-Control', 'private, no-store')
        .send(file.data);
    });

    app.post('/contracts/:documentId/link', {
      schema: { summary: 'Revoke or regenerate the public link', tags: TAGS, security: AUTH, body: toJsonSchema(linkActionSchema) },
    }, async (request: FastifyRequest<DocParams>, reply) =>
      ok(
        reply,
        await service.setPublicLink(await me(request), request.params.documentId, linkActionSchema.parse(request.body).action),
        'Link updated'
      ));
  });
}
