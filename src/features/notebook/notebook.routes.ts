import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { toJsonSchema } from '../../utils/json-schema';
import { resolveProfileIdFromUserId } from '../../utils/profile';
import { perUserRateLimit } from '../../utils/rate-limit';
import { requireAppActive } from '../platform-apps/platform-apps.service';
import { addSourceSchema, createPageSchema, movePageSchema, searchSchema } from './notebook.zod';
import { searchPages } from './notebook.search';
import { getLinks } from './notebook.links';
import { getDocumentRef, getReading } from './notebook.reading';
import { addSource, archivePage, createPage, deletePage, getArchived, getBacklinks, getTree, movePage, restorePage } from './notebook.service';

const envelope = {
  type: 'object',
  properties: {
    data: { type: ['object', 'null'], additionalProperties: true },
    error: { type: 'null' },
    message: { type: 'string' },
  },
};
const listEnvelope = {
  type: 'object',
  properties: {
    data: { type: 'array', items: { type: 'object', additionalProperties: true } },
    error: { type: 'null' },
    message: { type: 'string' },
  },
};
const tags = ['notebook'];
const idParams = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
const write = { rateLimit: perUserRateLimit(120) };

type P<T> = FastifyRequest<{ Params: T }>;
const author = (request: FastifyRequest) => resolveProfileIdFromUserId(request.user.userId);

/** The owner's private notebook, a platform app: a tree of `page` documents. Page content saves through /documents. */
export default async function notebookRoutes(app: FastifyInstance) {
  app.addHook('preHandler', async (request, reply) => {
    await app.authenticate(request, reply);
    // authenticate answers 401 without throwing; stop there.
    if (reply.sent) return;
    await requireAppActive(await author(request), 'notebook');
  });

  app.get('/tree', { schema: { summary: 'The notebook page tree', tags, response: { 200: listEnvelope } } }, async (request, reply) => {
    reply.send({ data: await getTree(await author(request)), error: null, message: 'Tree retrieved' });
  });

  app.get('/archived', { schema: { summary: 'Archived pages, one entry for each archiving', tags, response: { 200: listEnvelope } } }, async (request, reply) => {
    reply.send({ data: await getArchived(await author(request)), error: null, message: 'Archived pages retrieved' });
  });

  app.get('/search', { schema: { summary: 'Search the notebook pages, title and text', tags, querystring: toJsonSchema(searchSchema), response: { 200: listEnvelope } } }, async (request, reply) => {
    const { q } = searchSchema.parse(request.query);
    reply.send({ data: await searchPages(await author(request), q), error: null, message: 'Pages found' });
  });

  app.get('/links', { schema: { summary: 'Links between the notebook pages', tags, response: { 200: listEnvelope } } }, async (request, reply) => {
    reply.send({ data: await getLinks(await author(request)), error: null, message: 'Links retrieved' });
  });

  app.get('/reading', { schema: { summary: "The reader's notes on documents, by document", tags, response: { 200: listEnvelope } } }, async (request, reply) => {
    reply.send({ data: await getReading(await author(request)), error: null, message: 'Reading notes retrieved' });
  });

  app.get('/documents/:id', { schema: { summary: 'Where a filed document is now', tags, params: idParams, response: { 200: envelope } } }, async (request: P<{ id: string }>, reply: FastifyReply) => {
    reply.send({ data: await getDocumentRef(await author(request), request.params.id), error: null, message: 'Document found' });
  });

  app.get('/pages/:id/backlinks', { schema: { summary: 'Pages that link to this one, with the paragraphs where they do', tags, params: idParams, response: { 200: listEnvelope } } }, async (request: P<{ id: string }>, reply: FastifyReply) => {
    reply.send({ data: await getBacklinks(await author(request), request.params.id), error: null, message: 'Backlinks retrieved' });
  });

  app.post('/pages', { config: write, schema: { summary: 'Create a page (optionally inside another)', tags, body: toJsonSchema(createPageSchema), response: { 201: envelope } } }, async (request, reply) => {
    const page = await createPage(await author(request), createPageSchema.parse(request.body));
    reply.code(201).send({ data: page, error: null, message: 'Page created' });
  });

  app.patch('/pages/:id/move', { config: write, schema: { summary: 'Move a page to a parent and position', tags, params: idParams, body: toJsonSchema(movePageSchema), response: { 200: envelope } } }, async (request: P<{ id: string }>, reply: FastifyReply) => {
    await movePage(await author(request), request.params.id, movePageSchema.parse(request.body));
    reply.send({ data: null, error: null, message: 'Page moved' });
  });

  app.patch('/pages/:id/archive', { config: write, schema: { summary: 'Archive a page and its children', tags, params: idParams, response: { 200: envelope } } }, async (request: P<{ id: string }>, reply: FastifyReply) => {
    await archivePage(await author(request), request.params.id);
    reply.send({ data: null, error: null, message: 'Page archived' });
  });

  app.patch('/pages/:id/restore', { config: write, schema: { summary: 'Restore an archived page and what was archived with it', tags, params: idParams, response: { 200: envelope } } }, async (request: P<{ id: string }>, reply: FastifyReply) => {
    await restorePage(await author(request), request.params.id);
    reply.send({ data: null, error: null, message: 'Page restored' });
  });

  app.delete('/pages/:id', { config: write, schema: { summary: 'Delete an archived page and what was archived with it, for good', tags, params: idParams, response: { 200: envelope } } }, async (request: P<{ id: string }>, reply: FastifyReply) => {
    await deletePage(await author(request), request.params.id);
    reply.send({ data: null, error: null, message: 'Page deleted' });
  });

  app.post('/pages/:id/sources', { config: write, schema: { summary: 'File a passage of a published document at the end of a page', tags, params: idParams, body: toJsonSchema(addSourceSchema), response: { 201: envelope } } }, async (request: P<{ id: string }>, reply: FastifyReply) => {
    await addSource(await author(request), request.params.id, addSourceSchema.parse(request.body));
    reply.code(201).send({ data: null, error: null, message: 'Source added' });
  });
}
