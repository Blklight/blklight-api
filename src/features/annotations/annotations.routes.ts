import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { toJsonSchema } from '../../utils/json-schema';
import { resolveProfileIdFromUserId } from '../../utils/profile';
import { perUserRateLimit } from '../../utils/rate-limit';
import { annotationQuerySchema, createAnnotationSchema, updateAnnotationSchema } from './annotations.zod';
import { createAnnotation, deleteAnnotation, listAnnotations, updateAnnotation } from './annotations.service';

const ANNOTATION = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    trailId: { type: ['string', 'null'] },
    documentId: { type: ['string', 'null'] },
    sectionId: { type: ['string', 'null'] },
    anchor: {
      type: ['object', 'null'],
      properties: { exact: { type: 'string' }, prefix: { type: 'string' }, suffix: { type: 'string' } },
    },
    text: { type: 'string' },
    color: { type: ['string', 'null'] },
    board: { type: ['object', 'null'], properties: { x: { type: 'number' }, y: { type: 'number' } } },
    size: { type: ['object', 'null'], properties: { w: { type: 'number' }, h: { type: 'number' } } },
    visibility: { type: 'string' },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
  },
};
const one = { type: 'object', properties: { data: ANNOTATION, error: { type: 'null' }, message: { type: 'string' } } };
const many = {
  type: 'object',
  properties: { data: { type: 'array', items: ANNOTATION }, error: { type: 'null' }, message: { type: 'string' } },
};
const none = { type: 'object', properties: { data: { type: 'null' }, error: { type: 'null' }, message: { type: 'string' } } };
const idParams = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };

/** The reader's private notes (dossier and reading). Owner-only; writes are rate limited per user. */
export default async function annotationRoutes(app: FastifyInstance) {
  app.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    await app.authenticate(request, reply);
  });

  app.get('/', {
    schema: {
      summary: "List the reader's notes in a trail and/or on a document",
      tags: ['annotations'],
      querystring: toJsonSchema(annotationQuerySchema),
      response: { 200: many },
    },
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    const profileId = await resolveProfileIdFromUserId(request.user.userId);
    const query = annotationQuerySchema.parse(request.query);
    reply.send({ data: await listAnnotations(profileId, query), error: null, message: 'Annotations retrieved' });
  });

  app.post('/', {
    config: { rateLimit: perUserRateLimit(120) },
    schema: {
      summary: 'Create a note',
      tags: ['annotations'],
      body: toJsonSchema(createAnnotationSchema),
      response: { 201: one },
    },
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    const profileId = await resolveProfileIdFromUserId(request.user.userId);
    const parsed = createAnnotationSchema.parse(request.body);
    reply.code(201).send({ data: await createAnnotation(profileId, parsed), error: null, message: 'Annotation created' });
  });

  app.patch('/:id', {
    config: { rateLimit: perUserRateLimit(300) },
    schema: {
      summary: 'Update a note (text, color, section, anchor, board place or size)',
      tags: ['annotations'],
      params: idParams,
      body: toJsonSchema(updateAnnotationSchema),
      response: { 200: one },
    },
  }, async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const profileId = await resolveProfileIdFromUserId(request.user.userId);
    const parsed = updateAnnotationSchema.parse(request.body);
    const data = await updateAnnotation(profileId, request.params.id, parsed);
    reply.send({ data, error: null, message: 'Annotation updated' });
  });

  app.delete('/:id', {
    config: { rateLimit: perUserRateLimit(120) },
    schema: { summary: 'Delete a note', tags: ['annotations'], params: idParams, response: { 200: none } },
  }, async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const profileId = await resolveProfileIdFromUserId(request.user.userId);
    await deleteAnnotation(profileId, request.params.id);
    reply.send({ data: null, error: null, message: 'Annotation deleted' });
  });
}
