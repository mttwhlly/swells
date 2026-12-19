import { NextRequest, NextResponse } from 'next/server';
import { neon } from '@neondatabase/serverless';
import { LOCATIONS } from '@/lib/locations';
import { sendReliabilityAlert } from '@/lib/alerts';

export const maxDuration = 300;
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const startTime = Date.now();

  const databaseUrl = process.env.NEON_DATABASE_URL || process.env.DATABASE_URL;
  if (!databaseUrl) {
    return NextResponse.json({ error: 'Server configuration error: missing database connection string' }, { status: 500 });
  }
  const sql = neon(databaseUrl);

  try {
    console.log('🕐 CRON JOB STARTED (multi-location):', new Date().toISOString());

    const authHeader = request.headers.get('authorization');
    const cronSecret = process.env.CRON_SECRET;

    if (!cronSecret) {
      return NextResponse.json({ error: 'Server configuration error' }, { status: 500 });
    }
    if (authHeader !== `Bearer ${cronSecret}`) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    console.log(`✅ Authorized cron request — processing ${LOCATIONS.length} locations`);

    const bunServiceUrl = process.env.BUN_SERVICE_URL;
    if (!bunServiceUrl) {
      throw new Error('BUN_SERVICE_URL not configured');
    }

    // The Bun service calls back into this app for surf data and to save reports.
    // Use the public production domain: a Vercel Schedule invokes this route on the
    // deployment's *.vercel.app host, which sits behind Deployment Protection and
    // answers with a login redirect instead of JSON.
    const productionHost = process.env.VERCEL_PROJECT_PRODUCTION_URL;
    const vercelUrl = productionHost
      ? `https://${productionHost}`
      : `${request.headers.get('x-forwarded-proto') || 'https'}://${request.headers.get('host')}`;

    // Clear stale reports (>24h) for all locations
    const cleanupResult = await sql`
      DELETE FROM surf_reports
      WHERE timestamp < NOW() - INTERVAL '24 hours'
      RETURNING id
    `;
    console.log(`🗑️ Cleaned up ${cleanupResult.length} old reports (>24h)`);

    // Clear current cache for all locations
    const clearResult = await sql`
      DELETE FROM surf_reports
      WHERE timestamp >= NOW() - INTERVAL '24 hours'
      RETURNING id, location
    `;
    console.log(`🗑️ Cleared ${clearResult.length} current cached reports`);

    // Generate fresh report for each location sequentially
    const results: Array<{ slug: string; name: string; success: boolean; reportId?: string; error?: string }> = [];

    for (const location of LOCATIONS) {
      console.log(`🌊 Generating report for ${location.name}...`);

      try {
        const bunResponse = await fetch(`${bunServiceUrl}/cron/generate-fresh-report`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'SurfLab-Vercel-Cron/1.0' },
          body: JSON.stringify({
            cronSecret,
            vercelUrl,
            locationSlug: location.slug,
            locationName: location.name,
            localKnowledge: location.localKnowledge,
            voiceDescriptor: location.voiceDescriptor,
            spotFeatures: location.spotFeatures,
            lat: location.lat,
            lon: location.lon,
            timezone: location.timezone,
          }),
          signal: AbortSignal.timeout(45000)
        });

        if (bunResponse.ok) {
          const bunResult = await bunResponse.json();
          console.log(`✅ ${location.name}: report generated (${bunResult.actions?.new_report_id})`);
          results.push({ slug: location.slug, name: location.name, success: true, reportId: bunResult.actions?.new_report_id });
        } else {
          const errorText = await bunResponse.text();
          throw new Error(`Bun service returned ${bunResponse.status}: ${errorText}`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`❌ ${location.name} failed:`, message);
        results.push({ slug: location.slug, name: location.name, success: false, error: message });
      }
    }

    const succeeded = results.filter(r => r.success).length;
    const failed = results.filter(r => !r.success).length;
    const totalTime = Date.now() - startTime;

    console.log(`🎯 CRON COMPLETE: ${succeeded}/${LOCATIONS.length} locations generated in ${totalTime}ms`);

    if (failed > 0) {
      const failureLines = results
        .filter(r => !r.success)
        .map(r => `- ${r.name}: ${r.error}`)
        .join('\n');
      await sendReliabilityAlert(
        `Cron: ${failed}/${LOCATIONS.length} location(s) failed to generate`,
        `${succeeded}/${LOCATIONS.length} locations succeeded in ${totalTime}ms.\n\nFailed:\n${failureLines}\n\n` +
        `This run cleared these locations' cached reports before generating, so each will generate a report on demand at its next visit, until the next scheduled run or a manual retry.`
      );
    }

    // A non-2xx status when nothing was generated, so the schedule's execution
    // history records the run as failed instead of succeeded.
    return NextResponse.json({
      success: failed === 0,
      timestamp: new Date().toISOString(),
      performance: { total_time_ms: totalTime, within_timeout: totalTime < 55000 },
      actions: {
        old_reports_cleaned: cleanupResult.length,
        current_cache_cleared: clearResult.length,
        locations_succeeded: succeeded,
        locations_failed: failed,
        results,
      },
    }, { status: succeeded === 0 ? 502 : 200 });

  } catch (error) {
    const totalTime = Date.now() - startTime;
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('❌ CRON JOB FAILED:', error);

    await sendReliabilityAlert(
      'Cron job failed entirely',
      `The scheduled forecast-refresh cron threw before completing, after ${totalTime}ms.\n\nError: ${message}\n\n` +
      `No locations were refreshed this run — all locations are serving whatever is already cached.`
    );

    return NextResponse.json({
      success: false,
      error: 'Cron job failed',
      details: message,
      timestamp: new Date().toISOString(),
      performance: { total_time_ms: totalTime },
    }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  return GET(request);
}
