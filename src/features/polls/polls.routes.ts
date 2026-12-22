import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { toJsonSchema } from '../../utils/json-schema';
import { resolveProfileIdFromUserId } from '../../utils/profile';
import { perUserRateLimit } from '../../utils/rate-limit';
import { getPolls, votePoll } from './polls.service';
import { votePollSchema } from './polls.zod';

const POLL_RESULT_SCHEMA = {
  type: 'object',
  properties: {
    pollId: { type: 'string' },
    closed: { type: 'boolean' },
    totalVotes: { type: 'integer' },
    myVote: { type: 'array', items: { type: 'string' } },
    counts: { type: ['object', 'null'], additionalProperties: { type: 'integer' } },
  },
};

const envelope = (data: object) => ({
  200: {
    type: 'object',
    properties: { data, error: { type: 'null' }, message: { type: 'string' } },
  },
});

export default async function pollRoutes(app: FastifyInstance) {
  app.get('/documents/:id/polls', {
    schema: {
      summary: "Get a document's polls, with results where the reader may see them",
      tags: ['polls'],
      params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      response: envelope({ type: 'array', items: POLL_RESULT_SCHEMA }),
    },
  }, async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    // An expired session must answer 401, so the client renews it: read as a visitor, who voted would lose sight of it.
    let profileId: string | undefined;
    if (request.headers.authorization) {
      await app.authenticate(request, reply);
      if (reply.sent) return;
      profileId = await resolveProfileIdFromUserId(request.user.userId).catch(() => undefined);
    }

    reply.send({ data: await getPolls(request.params.id, profileId), error: null, message: 'OK' });
  });

  app.put('/documents/:id/polls/:pollId/vote', {
    config: { rateLimit: perUserRateLimit(30) },
    preHandler: [(request: FastifyRequest, reply: FastifyReply) => app.authenticate(request, reply)],
    schema: {
      summary: 'Vote in a poll, or change the vote',
      tags: ['polls'],
      params: {
        type: 'object',
        properties: { id: { type: 'string' }, pollId: { type: 'string' } },
        required: ['id', 'pollId'],
      },
      body: toJsonSchema(votePollSchema),
      response: envelope(POLL_RESULT_SCHEMA),
    },
  }, async (request, reply) => {
    const { id, pollId } = request.params as { id: string; pollId: string };
    const { optionIds } = votePollSchema.parse(request.body);
    const profileId = await resolveProfileIdFromUserId(request.user.userId);
    const result = await votePoll(profileId, id, pollId, optionIds);

    reply.send({ data: result, error: null, message: 'Vote saved' });
  });
}
