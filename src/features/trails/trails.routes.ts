import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { toJsonSchema } from '../../utils/json-schema';
import { resolveProfileIdFromUserId } from '../../utils/profile';
import { perUserRateLimit } from '../../utils/rate-limit';
import {
  addItemSchema,
  createSectionSchema,
  createTrailSchema,
  reorderItemsSchema,
  updateItemSchema,
  updateSectionSchema,
  updateTrailSchema,
} from './trails.zod';
import {
  addItem,
  createSection,
  createTrail,
  deleteSection,
  deleteTrail,
  getOwnTrail,
  getPublicTrail,
  listAuthorTrails,
  listMyTrails,
  markRead,
  publishTrail,
  removeItem,
  reorderItems,
  unpublishTrail,
  updateItem,
  updateSection,
  updateTrail,
} from './trails.service';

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
const tags = ['trails'];
const idParams = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
const params = (...names: string[]) => ({
  type: 'object',
  properties: Object.fromEntries(names.map((n) => [n, { type: 'string' }])),
  required: names,
});
const write = { rateLimit: perUserRateLimit(120) };

type P<T> = FastifyRequest<{ Params: T }>;
const author = (request: FastifyRequest) => resolveProfileIdFromUserId(request.user.userId);

/**
 * Study trails (the dossier). Reading a published trail needs no session;
 * everything else is the author's, except progress, which is the reader's.
 */
export default async function trailRoutes(app: FastifyInstance) {
  app.get('/', {
    schema: {
      summary: "An author's published trails, for their shelf (session optional)",
      tags,
      querystring: { type: 'object', properties: { author: { type: 'string', minLength: 1 } }, required: ['author'] },
      response: { 200: envelope },
    },
  }, async (request: FastifyRequest<{ Querystring: { author: string } }>, reply: FastifyReply) => {
    let profileId: string | undefined;
    try {
      await request.jwtVerify();
      profileId = await resolveProfileIdFromUserId(request.user.userId);
    } catch {
      profileId = undefined;
    }
    const shelf = await listAuthorTrails(request.query.author, profileId);
    reply.send({ data: shelf, error: null, message: 'Trails retrieved' });
  });

  app.get('/:username/:slug', {
    schema: { summary: 'Read a published trail (session optional: progress for a signed-in reader)', tags, params: params('username', 'slug'), response: { 200: envelope } },
  }, async (request: P<{ username: string; slug: string }>, reply: FastifyReply) => {
    let profileId: string | undefined;
    try {
      await request.jwtVerify();
      profileId = await resolveProfileIdFromUserId(request.user.userId);
    } catch {
      profileId = undefined;
    }
    const trail = await getPublicTrail(request.params.username, request.params.slug, profileId);
    reply.send({ data: trail, error: null, message: 'Trail retrieved' });
  });

  app.register(async (signedIn) => {
    signedIn.addHook('preHandler', async (request, reply) => {
      await app.authenticate(request, reply);
    });

    signedIn.get('/me', { schema: { summary: "The author's trails", tags, response: { 200: listEnvelope } } }, async (request, reply) => {
      reply.send({ data: await listMyTrails(await author(request)), error: null, message: 'Trails retrieved' });
    });

    signedIn.post('/', { config: write, schema: { summary: 'Create a trail (draft)', tags, body: toJsonSchema(createTrailSchema), response: { 201: envelope } } }, async (request, reply) => {
      const trail = await createTrail(await author(request), createTrailSchema.parse(request.body));
      reply.code(201).send({ data: trail, error: null, message: 'Trail created' });
    });

    signedIn.get('/:id', { schema: { summary: "The author's own trail, draft or published", tags, params: idParams, response: { 200: envelope } } }, async (request: P<{ id: string }>, reply) => {
      reply.send({ data: await getOwnTrail(await author(request), request.params.id), error: null, message: 'Trail retrieved' });
    });

    signedIn.patch('/:id', { config: write, schema: { summary: 'Update a trail', tags, params: idParams, body: toJsonSchema(updateTrailSchema), response: { 200: envelope } } }, async (request: P<{ id: string }>, reply) => {
      const trail = await updateTrail(await author(request), request.params.id, updateTrailSchema.parse(request.body));
      reply.send({ data: trail, error: null, message: 'Trail updated' });
    });

    signedIn.patch('/:id/publish', { config: write, schema: { summary: 'Publish a trail', tags, params: idParams, response: { 200: envelope } } }, async (request: P<{ id: string }>, reply) => {
      reply.send({ data: await publishTrail(await author(request), request.params.id), error: null, message: 'Trail published' });
    });

    signedIn.patch('/:id/unpublish', { config: write, schema: { summary: "Take a trail back to draft (readers' progress stays)", tags, params: idParams, response: { 200: envelope } } }, async (request: P<{ id: string }>, reply) => {
      reply.send({ data: await unpublishTrail(await author(request), request.params.id), error: null, message: 'Trail unpublished' });
    });

    signedIn.delete('/:id', { config: write, schema: { summary: 'Delete a trail', tags, params: idParams, response: { 200: envelope } } }, async (request: P<{ id: string }>, reply) => {
      await deleteTrail(await author(request), request.params.id);
      reply.send({ data: null, error: null, message: 'Trail deleted' });
    });

    signedIn.patch('/:id/progress/:itemId', { config: { rateLimit: perUserRateLimit(300) }, schema: { summary: 'Mark a document of the trail read', tags, params: params('id', 'itemId'), response: { 200: envelope } } }, async (request: P<{ id: string; itemId: string }>, reply) => {
      await markRead(await author(request), request.params.id, request.params.itemId);
      reply.send({ data: null, error: null, message: 'Progress saved' });
    });

    signedIn.post('/:id/items', { config: write, schema: { summary: 'Add one of my documents, published or draft', tags, params: idParams, body: toJsonSchema(addItemSchema), response: { 201: envelope } } }, async (request: P<{ id: string }>, reply) => {
      const item = await addItem(await author(request), request.params.id, addItemSchema.parse(request.body));
      reply.code(201).send({ data: item, error: null, message: 'Item added' });
    });

    signedIn.patch('/:id/items/reorder', { config: write, schema: { summary: 'Reorder every item of the trail', tags, params: idParams, body: toJsonSchema(reorderItemsSchema), response: { 200: envelope } } }, async (request: P<{ id: string }>, reply) => {
      await reorderItems(await author(request), request.params.id, reorderItemsSchema.parse(request.body).items);
      reply.send({ data: null, error: null, message: 'Items reordered' });
    });

    signedIn.patch('/:id/items/:itemId', { config: write, schema: { summary: "Update an item's tab, place, intro or sticker", tags, params: params('id', 'itemId'), body: toJsonSchema(updateItemSchema), response: { 200: envelope } } }, async (request: P<{ id: string; itemId: string }>, reply) => {
      const item = await updateItem(await author(request), request.params.id, request.params.itemId, updateItemSchema.parse(request.body));
      reply.send({ data: item, error: null, message: 'Item updated' });
    });

    signedIn.delete('/:id/items/:itemId', { config: write, schema: { summary: 'Remove an item', tags, params: params('id', 'itemId'), response: { 200: envelope } } }, async (request: P<{ id: string; itemId: string }>, reply) => {
      await removeItem(await author(request), request.params.id, request.params.itemId);
      reply.send({ data: null, error: null, message: 'Item removed' });
    });

    signedIn.post('/:id/sections', { config: write, schema: { summary: 'Add a tab', tags, params: idParams, body: toJsonSchema(createSectionSchema), response: { 201: envelope } } }, async (request: P<{ id: string }>, reply) => {
      const section = await createSection(await author(request), request.params.id, createSectionSchema.parse(request.body));
      reply.code(201).send({ data: section, error: null, message: 'Section created' });
    });

    signedIn.patch('/:id/sections/:sectionId', { config: write, schema: { summary: 'Update a tab', tags, params: params('id', 'sectionId'), body: toJsonSchema(updateSectionSchema), response: { 200: envelope } } }, async (request: P<{ id: string; sectionId: string }>, reply) => {
      const section = await updateSection(await author(request), request.params.id, request.params.sectionId, updateSectionSchema.parse(request.body));
      reply.send({ data: section, error: null, message: 'Section updated' });
    });

    signedIn.delete('/:id/sections/:sectionId', { config: write, schema: { summary: 'Remove a tab (its items stay, without one)', tags, params: params('id', 'sectionId'), response: { 200: envelope } } }, async (request: P<{ id: string; sectionId: string }>, reply) => {
      await deleteSection(await author(request), request.params.id, request.params.sectionId);
      reply.send({ data: null, error: null, message: 'Section deleted' });
    });
  });
}
