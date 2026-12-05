import type { FastifyInstance } from 'fastify';
import type { CatalogBlockRuntime } from './catalog-block-runtime.js';
import type { ServingMode } from '../serving-gate.js';

export const catalogBlockStartupPath = '/internal/ops/catalog-block-startup';
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
type StartupMetrics = Pick<ReturnType<CatalogBlockRuntime['metrics']>, 'loaded' | 'saturated' | 'control' |
  'installedFxByLocale' | 'installedFxVersionByLocale' | 'overviewCoverage'>;

export function registerCatalogBlockStartupRoute(app: FastifyInstance, mode: () => ServingMode,
  read: () => StartupMetrics | undefined) {
  app.get(catalogBlockStartupPath, { schema: { hide: true }, exposeHeadRoute: false }, async (request, reply) => {
    // Trust the real TCP socket only. The reverse proxy has its own separate address.
    if (!loopback.has(request.raw.socket.remoteAddress ?? '') || mode() !== 'candidate') {
      return reply.code(404).send();
    }
    reply.header('cache-control', 'no-store');
    const status = read();
    return { readBlocks: status && { loaded: status.loaded, saturated: status.saturated,
      control: { active: status.control?.active === true }, installedFxByLocale: status.installedFxByLocale,
      installedFxVersionByLocale: status.installedFxVersionByLocale, overviewCoverage: status.overviewCoverage } };
  });
}
