import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { toJsonSchema } from '../../utils/json-schema';
import { resolveProfileIdFromUserId } from '../../utils/profile';
import { perUserRateLimit } from '../../utils/rate-limit';
import { getAssessment, getPassport, setAssessment, setResultPublic, submitAttempt } from './assessments.service';
import { setAssessmentSchema, setPublicSchema, submitAttemptSchema } from './assessments.zod';

const TALLY = { right: { type: 'integer' }, total: { type: 'integer' } };
const NULLABLE_TEXT = { type: ['string', 'null'] };

const ENTRY = {
  type: 'object',
  properties: {
    documentId: { type: 'string' },
    title: { type: 'string' },
    abstract: NULLABLE_TEXT,
    publishedAt: NULLABLE_TEXT,
    author: { type: ['object', 'null'], properties: { username: { type: 'string' }, displayName: NULLABLE_TEXT } },
    slug: NULLABLE_TEXT,
    percent: { type: 'integer' },
    submittedAt: { type: 'string' },
    attempts: { type: 'integer' },
    levels: { type: 'array', items: { type: 'string' } },
    questions: { type: 'object', properties: TALLY },
    own: {
      type: ['object', 'null'],
      properties: {
        isPublic: { type: 'boolean' },
        byLevel: { type: 'array', items: { type: 'object', properties: { level: { type: 'string' }, ...TALLY } } },
        improve: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              topic: NULLABLE_TEXT,
              questions: {
                type: 'array',
                items: { type: 'object', properties: { question: { type: 'string' }, explanation: NULLABLE_TEXT } },
              },
            },
          },
        },
        retryAt: NULLABLE_TEXT,
      },
    },
  },
};

const STATUS = {
  isAuthor: { type: 'boolean' },
  questions: { type: 'integer' },
  minQuestions: { type: 'integer' },
  retryAt: NULLABLE_TEXT,
  result: { ...ENTRY, type: ['object', 'null'] },
};

const envelope = (data: object) => ({
  200: {
    type: 'object',
    properties: { data, error: { type: 'null' }, message: { type: 'string' } },
  },
});
const params = (name: string) => ({
  type: 'object',
  properties: { [name]: { type: 'string' } },
  required: [name],
});

export default async function assessmentRoutes(app: FastifyInstance) {
  const signedIn = [(request: FastifyRequest, reply: FastifyReply) => app.authenticate(request, reply)];
  const tags = ['assessments'];

  app.put('/documents/:id/assessment', {
    config: { rateLimit: perUserRateLimit(30) },
    preHandler: signedIn,
    schema: {
      summary: 'Make a tutorial graded, or turn it back into practice',
      tags,
      params: params('id'),
      body: toJsonSchema(setAssessmentSchema),
      response: envelope({ type: 'null' }),
    },
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { enabled } = setAssessmentSchema.parse(request.body);
    await setAssessment(await resolveProfileIdFromUserId(request.user.userId), id, enabled);
    reply.send({ data: null, error: null, message: 'Assessment updated' });
  });

  app.get('/documents/:id/assessment', {
    preHandler: signedIn,
    schema: {
      summary: 'Where the current profile stands in a graded tutorial',
      tags,
      params: params('id'),
      response: envelope({ type: 'object', properties: STATUS }),
    },
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const data = await getAssessment(await resolveProfileIdFromUserId(request.user.userId), id);
    reply.send({ data, error: null, message: 'OK' });
  });

  app.post('/documents/:id/assessment/attempts', {
    config: { rateLimit: perUserRateLimit(10) },
    preHandler: signedIn,
    schema: {
      summary: 'Hand in the answers of a graded tutorial',
      tags,
      params: params('id'),
      body: toJsonSchema(submitAttemptSchema),
      response: envelope({
        type: 'object',
        properties: { ...STATUS, attempt: { type: 'object', properties: { percent: { type: 'integer' } } } },
      }),
    },
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { answers } = submitAttemptSchema.parse(request.body);
    const data = await submitAttempt(await resolveProfileIdFromUserId(request.user.userId), id, answers);
    reply.send({ data, error: null, message: 'Assessment graded' });
  });

  app.get('/profiles/:username/passport', {
    schema: {
      summary: "Someone's graded tutorials: all of them for their owner, the public ones for anyone else",
      tags,
      params: params('username'),
      response: envelope({ type: 'array', items: ENTRY }),
    },
  }, async (request, reply) => {
    // An expired session must answer 401, so the client renews it: read as a visitor, the owner would lose entries.
    let profileId: string | undefined;
    if (request.headers.authorization) {
      await app.authenticate(request, reply);
      if (reply.sent) return;
      profileId = await resolveProfileIdFromUserId(request.user.userId).catch(() => undefined);
    }
    const { username } = request.params as { username: string };
    reply.send({ data: await getPassport(username, profileId), error: null, message: 'OK' });
  });

  app.patch('/passport/:documentId', {
    config: { rateLimit: perUserRateLimit(30) },
    preHandler: signedIn,
    schema: {
      summary: 'Show a result on the public profile, or take it back',
      tags,
      params: params('documentId'),
      body: toJsonSchema(setPublicSchema),
      response: envelope({ type: 'null' }),
    },
  }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string };
    const { isPublic } = setPublicSchema.parse(request.body);
    await setResultPublic(await resolveProfileIdFromUserId(request.user.userId), documentId, isPublic);
    reply.send({ data: null, error: null, message: 'Result updated' });
  });
}
