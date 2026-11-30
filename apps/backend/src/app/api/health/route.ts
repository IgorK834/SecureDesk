import { db } from '../../../server/db/client';
import { sql } from 'drizzle-orm';
import { defineRoute } from '../../../server/http/route-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Public on purpose (a load balancer has no session) and on the conformance test's allowlist.
export const GET = defineRoute({
  name: 'health',
  auth: 'public',
  handler: async () => {
    try {
      await db.execute(sql`SELECT 1 FROM audit_log LIMIT 1`);
      return Response.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } });
    } catch {
      return Response.json(
        { status: 'unavailable' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    }
  },
});
