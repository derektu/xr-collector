import type { FastifyInstance, FastifyReply, FastifyRequest, RouteGenericInterface } from 'fastify';
import type { ApiRoute, ResponseOf, RouteVaultAccess } from '../../shared/api/api-routes.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    vaultAccess?: RouteVaultAccess;
    extension?: boolean;
  }
}

export type RouteHandler<Route, Generic extends RouteGenericInterface> = [ResponseOf<Route>] extends [never]
  ? (request: FastifyRequest<Generic>, reply: FastifyReply) => Promise<FastifyReply | void>
  : (request: FastifyRequest<Generic>, reply: Pick<FastifyReply, 'raw'>) => Promise<ResponseOf<Route>>;

export function serve<Route extends ApiRoute<unknown, unknown, unknown>, Generic extends RouteGenericInterface = RouteGenericInterface>(
  app: FastifyInstance, route: Route, handler: RouteHandler<Route, Generic>,
): void {
  const { status, bodyLimit, extension } = route;
  app.route({
    method: route.method,
    url: route.path,
    ...(bodyLimit !== undefined ? { bodyLimit } : {}),
    config: { ...(route.access ? { vaultAccess: route.access } : {}), ...(extension ? { extension } : {}) },
    handler: async (request, reply) => {
      if (status !== undefined) void reply.code(status);
      const answer = await (handler as (request: FastifyRequest<Generic>, reply: FastifyReply) => Promise<unknown>)(request as FastifyRequest<Generic>, reply);
      return answer;
    },
  });
}

// External: Fastify percent-decodes the path before it matches a route, so `/%61pi/health` reaches `/api/health`;
// `request.url` stays as the client sent it, and `routeOptions.url` is undefined when no route matched.
// https://fastify.dev/docs/v5.12.x/Reference/Request/
export function isApiRequest(request: FastifyRequest): boolean {
  return (request.routeOptions.url ?? request.url).startsWith('/api/');
}

export function requestPath(request: FastifyRequest): string {
  return request.routeOptions.url ?? request.url.replace(/\?.*$/su, '');
}
