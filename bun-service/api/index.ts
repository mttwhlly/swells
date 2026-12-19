// Vercel Function entrypoint (Bun runtime). Every path is rewritten here by vercel.json, so the
// service keeps its existing URLs (/health, /generate-surf-report, /cron/generate-fresh-report).
// Local dev and Docker still use the serve() block in ../index.ts.
import { handleRequest } from '../index'

export default {
  async fetch(req: Request): Promise<Response> {
    try {
      return await handleRequest(req)
    } catch (error) {
      console.error('🚨 Request failed:', error)
      return Response.json(
        { error: 'Internal error', details: error instanceof Error ? error.message : String(error) },
        { status: 500 },
      )
    }
  },
}
