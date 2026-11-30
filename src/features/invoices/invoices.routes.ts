import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { toJsonSchema } from '../../utils/json-schema';
import { resolveProfileIdFromUserId } from '../../utils/profile';
import * as service from './invoices.service';
import type { OwnerKey } from './invoices.types';
import {
  brandSchema,
  clientSchema,
  createInvoiceSchema,
  decisionSchema,
  invoiceDraftSchema,
  linkActionSchema,
  listInvoicesQuerySchema,
  ownerQuerySchema,
  paymentSchema,
  ratesQuerySchema,
  statusSchema,
} from './invoices.zod';
import { getRates } from './invoices.rates';
import { requireAppActive } from '../platform-apps/platform-apps.service';

const TAGS = ['invoices'];
const AUTH = [{ bearerAuth: [] }];

type IdParams = { Params: { id: string } };

const ok = (reply: FastifyReply, data: unknown, message: string, code = 200) =>
  reply.code(code).send({ data, error: null, message });

const me = (request: FastifyRequest) => resolveProfileIdFromUserId(request.user.userId);
const ownerOf = (request: FastifyRequest) => ownerQuerySchema.parse(request.query).owner as OwnerKey;

/**
 * Quotes and invoices. Everything under /invoices needs a session and is
 * scoped by owner ("me" or "org:<id>"); /public/invoices/:token is the
 * client's link and needs only the token.
 */
export default async function invoiceRoutes(app: FastifyInstance) {
  // ── Public link (no session) ──
  app.get('/public/invoices/:token', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: { summary: 'Read a sent quote or invoice through its public link', tags: TAGS },
  }, async (request: FastifyRequest<{ Params: { token: string } }>, reply) => {
    // Optional session: the owner's own visits must not count as "viewed".
    let viewer: string | null = null;
    try {
      await request.jwtVerify();
      viewer = await me(request);
    } catch {
      viewer = null;
    }
    ok(reply, await service.getPublicInvoice(request.params.token, viewer), 'Invoice retrieved');
  });

  app.post('/public/invoices/:token/decision', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: {
      summary: 'Approve or reject a quote through its public link',
      tags: TAGS,
      body: toJsonSchema(decisionSchema),
    },
  }, async (request: FastifyRequest<{ Params: { token: string } }>, reply) => {
    const body = decisionSchema.parse(request.body);
    ok(reply, await service.decideQuote(request.params.token, body, request.ip), 'Decision recorded');
  });

  await app.register(async function protectedInvoices(app: FastifyInstance) {
    app.addHook('preHandler', async (request, reply) => {
      await app.authenticate(request, reply);
      // authenticate answers 401 without throwing; stop there.
      if (reply.sent) return;
      // The public link above is never gated: the client has no account.
      await requireAppActive(await me(request), 'invoices');
    });

    // ── Brand ──
    app.get('/invoices/brand', {
      schema: { summary: 'Get the brand of an owner', tags: TAGS, security: AUTH, querystring: toJsonSchema(ownerQuerySchema) },
    }, async (request, reply) => ok(reply, await service.getBrand(await me(request), ownerOf(request)), 'Brand retrieved'));

    app.put('/invoices/brand', {
      schema: {
        summary: 'Save the brand of an owner (owners and admins)',
        tags: TAGS,
        security: AUTH,
        querystring: toJsonSchema(ownerQuerySchema),
        body: toJsonSchema(brandSchema),
      },
    }, async (request, reply) =>
      ok(reply, await service.saveBrand(await me(request), ownerOf(request), brandSchema.parse(request.body)), 'Brand saved'));

    // ── Clients ──
    app.get('/invoices/clients', {
      schema: { summary: 'List clients of an owner', tags: TAGS, security: AUTH, querystring: toJsonSchema(ownerQuerySchema) },
    }, async (request, reply) => ok(reply, await service.listClients(await me(request), ownerOf(request)), 'Clients retrieved'));

    app.post('/invoices/clients', {
      schema: {
        summary: 'Create a client',
        tags: TAGS,
        security: AUTH,
        querystring: toJsonSchema(ownerQuerySchema),
        body: toJsonSchema(clientSchema),
      },
    }, async (request, reply) =>
      ok(reply, await service.createClient(await me(request), ownerOf(request), clientSchema.parse(request.body)), 'Client created', 201));

    app.patch('/invoices/clients/:id', {
      schema: {
        summary: 'Update a client',
        tags: TAGS,
        security: AUTH,
        querystring: toJsonSchema(ownerQuerySchema),
        body: toJsonSchema(clientSchema),
      },
    }, async (request: FastifyRequest<IdParams>, reply) =>
      ok(
        reply,
        await service.updateClient(await me(request), ownerOf(request), request.params.id, clientSchema.parse(request.body)),
        'Client updated'
      ));

    app.delete('/invoices/clients/:id', {
      schema: { summary: 'Delete a client (owners and admins)', tags: TAGS, security: AUTH, querystring: toJsonSchema(ownerQuerySchema) },
    }, async (request: FastifyRequest<IdParams>, reply) => {
      await service.deleteClient(await me(request), ownerOf(request), request.params.id);
      ok(reply, null, 'Client deleted');
    });

    // ── Invoices ──
    app.get('/invoices', {
      schema: { summary: 'List quotes and invoices of an owner', tags: TAGS, security: AUTH, querystring: toJsonSchema(listInvoicesQuerySchema) },
    }, async (request, reply) => {
      const q = listInvoicesQuerySchema.parse(request.query);
      ok(reply, await service.listInvoices(await me(request), q.owner as OwnerKey, q.filter), 'Invoices retrieved');
    });

    app.get('/invoices/rates', {
      schema: {
        summary: 'Daily ECB exchange rates for a base currency (null when unavailable)',
        tags: TAGS,
        security: AUTH,
        querystring: toJsonSchema(ratesQuerySchema),
      },
    }, async (request, reply) => ok(reply, await getRates(ratesQuerySchema.parse(request.query).base), 'Rates retrieved'));

    app.get('/invoices/stats', {
      schema: { summary: 'Receivable, overdue and received totals per currency', tags: TAGS, security: AUTH, querystring: toJsonSchema(ownerQuerySchema) },
    }, async (request, reply) => ok(reply, await service.getInvoiceStats(await me(request), ownerOf(request)), 'Stats retrieved'));

    app.post('/invoices', {
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: { summary: 'Create a draft quote or invoice', tags: TAGS, security: AUTH, body: toJsonSchema(createInvoiceSchema) },
    }, async (request, reply) => {
      const body = createInvoiceSchema.parse(request.body);
      ok(reply, await service.createInvoice(await me(request), body.owner as OwnerKey, body.kind, body.projectName), 'Invoice created', 201);
    });

    app.get('/invoices/:id', {
      schema: { summary: 'Get a quote or invoice', tags: TAGS, security: AUTH },
    }, async (request: FastifyRequest<IdParams>, reply) =>
      ok(reply, await service.getInvoice(await me(request), request.params.id), 'Invoice retrieved'));

    app.put('/invoices/:id', {
      schema: { summary: 'Save a draft', tags: TAGS, security: AUTH, body: toJsonSchema(invoiceDraftSchema) },
    }, async (request: FastifyRequest<IdParams>, reply) =>
      ok(reply, await service.updateInvoice(await me(request), request.params.id, invoiceDraftSchema.parse(request.body)), 'Invoice saved'));

    app.delete('/invoices/:id', {
      schema: { summary: 'Delete a draft', tags: TAGS, security: AUTH },
    }, async (request: FastifyRequest<IdParams>, reply) => {
      await service.deleteInvoice(await me(request), request.params.id);
      ok(reply, null, 'Invoice deleted');
    });

    app.post('/invoices/:id/send', {
      schema: { summary: 'Send: freeze snapshots and create the public link (owners and admins)', tags: TAGS, security: AUTH },
    }, async (request: FastifyRequest<IdParams>, reply) =>
      ok(reply, await service.sendInvoice(await me(request), request.params.id), 'Invoice sent'));

    app.post('/invoices/:id/duplicate', {
      schema: { summary: 'Duplicate into a new draft', tags: TAGS, security: AUTH },
    }, async (request: FastifyRequest<IdParams>, reply) =>
      ok(reply, await service.duplicateInvoice(await me(request), request.params.id), 'Invoice duplicated', 201));

    app.post('/invoices/:id/convert', {
      schema: { summary: 'Turn an approved quote into an invoice draft', tags: TAGS, security: AUTH },
    }, async (request: FastifyRequest<IdParams>, reply) =>
      ok(reply, await service.convertQuote(await me(request), request.params.id), 'Invoice created', 201));

    app.post('/invoices/:id/status', {
      schema: { summary: 'Mark as paid or void', tags: TAGS, security: AUTH, body: toJsonSchema(statusSchema) },
    }, async (request: FastifyRequest<IdParams>, reply) =>
      ok(reply, await service.setInvoiceStatus(await me(request), request.params.id, statusSchema.parse(request.body).status), 'Status updated'));

    app.post('/invoices/:id/payments', {
      schema: { summary: 'Record a payment', tags: TAGS, security: AUTH, body: toJsonSchema(paymentSchema) },
    }, async (request: FastifyRequest<IdParams>, reply) =>
      ok(reply, await service.recordPayment(await me(request), request.params.id, paymentSchema.parse(request.body)), 'Payment recorded', 201));

    app.delete('/invoices/:id/payments/:paymentId', {
      schema: { summary: 'Remove a payment', tags: TAGS, security: AUTH },
    }, async (request: FastifyRequest<{ Params: { id: string; paymentId: string } }>, reply) =>
      ok(reply, await service.deletePayment(await me(request), request.params.id, request.params.paymentId), 'Payment removed'));

    app.post('/invoices/:id/link', {
      schema: { summary: 'Revoke or regenerate the public link', tags: TAGS, security: AUTH, body: toJsonSchema(linkActionSchema) },
    }, async (request: FastifyRequest<IdParams>, reply) =>
      ok(reply, await service.setPublicLink(await me(request), request.params.id, linkActionSchema.parse(request.body).action), 'Link updated'));
  });
}
