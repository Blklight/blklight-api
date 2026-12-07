import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { toJsonSchema } from '../../utils/json-schema';
import { perUserRateLimit } from '../../utils/rate-limit';
import { z } from 'zod';
import { toggleBookmark, getMyBookmarks, isBookmarked } from './bookmarks.service';
import { resolveProfileIdFromUserId } from '../../utils/profile';

interface JwtPayload {
  userId: string;
  email: string;
  role: string;
}

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: JwtPayload;
    user: JwtPayload;
  }
}

const bookmarkQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20).optional(),
});

export default async function bookmarksRoutes(app: FastifyInstance) {
  app.post('/documents/:id/bookmark', {
    config: { rateLimit: perUserRateLimit(30) },
    preHandler: [(request: FastifyRequest, reply: FastifyReply) => app.authenticate(request, reply)],
    schema: {
      summary: 'Toggle bookmark on a document',
      tags: ['bookmarks'],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
        required: ['id'],
      },
      response: {
        200: {
          type: 'object',
          properties: {
            data: {
              type: 'object',
              properties: {
                bookmarked: { type: 'boolean' },
              },
            },
            error: { type: 'null' },
            message: { type: 'string' },
          },
        },
      },
    },
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { userId } = request.user;

    const profileId = await resolveProfileIdFromUserId(userId);
    const result = await toggleBookmark(profileId, id);

    reply.send({
      data: result,
      error: null,
      message: result.bookmarked ? 'Bookmark added' : 'Bookmark removed',
    });
  });

  app.get('/documents/:id/bookmark', {
    preHandler: [(request: FastifyRequest, reply: FastifyReply) => app.authenticate(request, reply)],
    schema: {
      summary: 'Whether the current user saved a document',
      tags: ['bookmarks'],
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
        required: ['id'],
      },
      response: {
        200: {
          type: 'object',
          properties: {
            data: {
              type: 'object',
              properties: {
                bookmarked: { type: 'boolean' },
              },
            },
            error: { type: 'null' },
            message: { type: 'string' },
          },
        },
      },
    },
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const profileId = await resolveProfileIdFromUserId(request.user.userId);

    reply.send({
      data: { bookmarked: await isBookmarked(profileId, id) },
      error: null,
      message: 'OK',
    });
  });

  app.get('/bookmarks/me', {
    preHandler: [(request: FastifyRequest, reply: FastifyReply) => app.authenticate(request, reply)],
    schema: {
      summary: 'Get my bookmarks',
      tags: ['bookmarks'],
      querystring: toJsonSchema(bookmarkQuerySchema),
      response: {
        200: {
          type: 'object',
          properties: {
            data: {
              type: 'object',
              properties: {
                items: { type: 'array' },
                nextCursor: { type: ['string', 'null'] },
                total: { type: 'number' },
              },
            },
            error: { type: 'null' },
            message: { type: 'string' },
          },
        },
        400: {
          type: 'object',
          properties: {
            data: { type: 'null' },
            error: { type: 'object', additionalProperties: true },
            message: { type: 'string' },
          },
        },
      },
    },
  }, async (request, reply) => {
    const { userId } = request.user;
    const parsed = bookmarkQuerySchema.parse(request.query);
    const profileId = await resolveProfileIdFromUserId(userId);
    const result = await getMyBookmarks(profileId, parsed);

    reply.send({
      data: result,
      error: null,
      message: 'Bookmarks retrieved',
    });
  });
}
