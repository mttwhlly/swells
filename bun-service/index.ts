import { serve } from "bun"
import { APICallError, generateText, Output, RetryError, type LanguageModel } from 'ai'
import { anthropic } from '@ai-sdk/anthropic'
import { openai } from '@ai-sdk/openai'
import { z } from 'zod'

const surfReportSchema = z.object({
  conditionsAnalysis: z.string().min(80).describe("Paragraph 1 of the surf report — follow the prompt's angle and structure instructions exactly, do not default to a generic conditions-summary opener"),
  recommendationsAndOutlook: z.string().min(60).describe("Paragraph 2 of the surf report — a single clear recommendation and honest verdict, not a rundown of every spot. Do not restate paragraph 1"),

  recommendations: z.object({
    boardType: z.string().describe("General board type recommendation (longboard, shortboard, funboard) - NO specific sizes"),
    // Nullable, not optional: OpenAI's strict json_schema requires every property to be listed.
    wetsuitThickness: z.string().nullable().describe("Wetsuit recommendation, or null if none is needed"),
    skillLevel: z.enum(['beginner', 'intermediate', 'advanced']).describe("Recommended skill level"),
    bestSpots: z.array(z.string()).describe("The example spot(s) actually named in paragraph 2, reflecting the geographic setup that matches today's conditions. Empty if paragraph 2 said the options are comparable today rather than naming one."),
    timingAdvice: z.string().describe("When to surf — or when to check back if conditions are not currently viable. Must stay within the prompt's Daylight Window (never recommend surfing, or waiting for a tide change, after sunset or before sunrise).")
  })
})

// Deterministic sanity checks run against every model's output before it's trusted —
// mirrors the bounds-checking style in src/app/api/surfability/route.ts. Catches the two
// failure modes prompt instructions alone can't guarantee: the model contradicting a
// ground-truth fact it was told to use verbatim (the exact bug fixed in d590e12), and
// output that's technically schema-valid but too short/long to be the report described
// in the prompt. A tier that fails validation is treated the same as a thrown error —
// the caller moves on to the next model, then to the deterministic template.
export interface ReportValidationIssue {
  code: 'banned_opener' | 'word_count' | 'wind_contradiction' | 'fabricated_crowd_count' | 'stock_phrase'
    | 'size_in_feet' | 'restated_orientation' | 'wrong_date' | 'wrong_day_reference'
  detail: string
}

const BANNED_OPENERS = [/^right now,?\s+we'?re looking at/i, /^we'?re looking at/i]

// Quoting a size in feet understates the surf: every upstream source reports significant
// wave height measured offshore, which is smaller than the face a surfer rides, and the
// whole reason waveSizeOf hands the prompt a body-scale label instead. Measured at 0% for
// 278 reports since the prompt stopped passing a height in feet at all, so this gate is
// insurance against a model or prompt change reintroducing it, not a live problem.
//
// In a two-paragraph surf report a height in feet is a size claim unless it is plainly a
// tide height (the prompt does supply that in feet), a depth, or a distance — hence the
// exclusion rather than a wave-context requirement, which missed bare "1.8 feet just
// doesn't have the juice".
const FEET_NUMBER = String.raw`(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty)`
const SIZE_IN_FEET_PATTERN = new RegExp(
  String.raw`\b${FEET_NUMBER}(?:\s*(?:-|–|to|\+)\s*${FEET_NUMBER})?[\s-]?(?:ft|foot|feet|footer)s?\b`, 'gi')
const FEET_BUT_NOT_A_SIZE = /\btides?\b|\btidal\b|\bhigh at\b|\blow at\b|\bdepth\b|\bdeep(?:er)?\b|\bof water\b|\bwater under\b|\bunder you\b|\bfrom (?:the )?(?:shore|beach|pier|bank)\b|\boff (?:the )?(?:shore|beach|pier|bank)\b|\bout from\b|\brange\b/i

function findSizeInFeet(text: string): string | null {
  for (const m of text.matchAll(SIZE_IN_FEET_PATTERN)) {
    const context = text.slice(Math.max(0, m.index - 30), m.index + m[0].length + 30)
    if (FEET_BUT_NOT_A_SIZE.test(context)) continue
    return m[0]
  }
  return null
}

// LOCAL KNOWLEDGE opens with the spot's cardinal orientation so the model can reason about
// swell and wind angles — not so it can tell the reader which way the beach faces, which
// is implied by the location and says nothing. The prompt note alone took this from 18% to
// 3.4% of reports; the gate removes the rest.
const RESTATED_ORIENTATION_PATTERN =
  /\b(?:north|south|east|west|northeast|northwest|southeast|southwest)[\s-]facing\b|\bfac(?:es|ing)\s+(?:due\s+)?(?:north|south|east|west)\b/i

// Weekdays only, deliberately. The prompt's date rule is already obeyed — across 318
// pooled eval reports the model named the wrong weekday zero times — so this is a cheap
// deterministic backstop against a regression, not a fix for a live problem.
//
// Month names are left to the prose rule: the only two month mentions in that corpus were
// legitimate seasonal outlook ("come back when the nor'easters start rolling in
// September"), which is forward-looking, not a claim about what today is.
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function findWrongWeekday(text: string, localDate: string): string | null {
  for (const day of WEEKDAY_NAMES) {
    if (localDate.includes(day)) continue
    const m = text.match(new RegExp(String.raw`\b${day}\b`, 'i'))
    if (m) return m[0]
  }
  return null
}

// There is no data source anywhere in the pipeline for who is actually in the water —
// /api/surfability has no webcam or crowd sensor. Catches the model inventing a headcount
// or specific-people claim (e.g. "maybe a dozen heads out at Vilano") when the "crowd/vibe"
// opening angle gets picked with nothing real to describe.
// Plural "heads" only: singular "head out" is the verb ("head out once it's light"), and
// gating it rejected compliant night reports, which point the reader to sunrise.
const CROWD_COUNT_PATTERN = /\b(?:a\s+)?(?:handful|dozen|couple|few|bunch)\s+of\s+(?:surfers|guys|people|heads)\b|\b\d+\s+(?:surfers|guys|people|heads)\b|\bheads\s+(?:out|in the water)\b|\b(?:empty|crowded|packed)\s+lineup\b/i

// Worn-out surf-report crutches. Single source of truth: the AVOID STOCK PHRASES line in
// createDetailedSurfPrompt is generated from STOCK_PHRASES, so the list the model is told
// to avoid and the list we measure against can't drift apart.
//
// Split into two tiers because measured incidence differs by an order of magnitude.
// Across 30 eval reports, the prompt instruction alone was ~0% effective: 4-5 of every 10
// reports still contained a banned phrase. But "honestly" accounted for the large majority
// of hits on its own — it's an ordinary adverb, not a surf cliche like "bathwater warm" —
// so rejecting on it would bounce ~45% of Haiku output into the gpt-4o-mini retry (which
// also uses it), risking fallthrough to the deterministic template. The distinctive
// phrases sit at ~13% incidence, which the retry ladder absorbs comfortably.
export const GATED_STOCK_PHRASES = [
  'bathwater warm',
  'real talk',
  'quick and choppy',
  'worth the paddle out',
  'get your feet wet',
  'is your best bet',
] as const

// Monitored by the eval harness only — never a rejection reason.
const MONITORED_STOCK_PHRASES = ['honestly'] as const

export const STOCK_PHRASES = [...GATED_STOCK_PHRASES, ...MONITORED_STOCK_PHRASES] as const

const patternsFor = (phrases: readonly string[]) => phrases.map(p =>
  new RegExp(`\\b${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi')
)

const GATED_STOCK_PATTERNS = patternsFor(GATED_STOCK_PHRASES)
const ALL_STOCK_PATTERNS = patternsFor(STOCK_PHRASES)

// Every banned phrase, gated or merely monitored — the eval harness's compliance metric.
export function findStockPhrases(text: string): string[] {
  return ALL_STOCK_PATTERNS.flatMap(re => text.match(re) ?? [])
}

// A night report is deliberately terse — the prompt asks for a one-line paragraph 2 that
// just points to sunrise — so the daytime 25-word floor would reject every compliant one.
const NIGHT_MIN_PARAGRAPH_WORDS = 8

// Between local midnight and sunrise, the next light is *later today*. "Tonight" and
// "tomorrow" are both wrong then, and the prompt saying so was not enough on its own.
// Before midnight both are right, so this only ever applies once the date has turned over.
const WRONG_DAY_REFERENCE_PATTERN = /\b(tonight|tomorrow)\b/i

export function findWrongDayReference(text: string, viability: SessionViability | null): string | null {
  if (viability === null || viability.viable || viability.reason !== 'night' || !viability.sunriseIsLaterToday) return null
  return text.match(WRONG_DAY_REFERENCE_PATTERN)?.[0] ?? null
}

export function validateReportText(
  paragraphs: string[],
  windDescription: string | null,
  localDate: string | null = null,
  viability: SessionViability | null = null,
): ReportValidationIssue[] {
  const issues: ReportValidationIssue[] = []
  const combined = paragraphs.join(' ')

  const firstParagraph = paragraphs[0]?.trim() ?? ''
  if (BANNED_OPENERS.some(re => re.test(firstParagraph))) {
    issues.push({ code: 'banned_opener', detail: 'Opens with the generic "looking at" cliche' })
  }

  const isNight = viability !== null && !viability.viable && viability.reason === 'night'
  const minWords = isNight ? NIGHT_MIN_PARAGRAPH_WORDS : 25
  paragraphs.forEach((p, i) => {
    const words = p.trim().split(/\s+/).filter(Boolean).length
    if (words < minWords || words > 130) {
      issues.push({ code: 'word_count', detail: `Paragraph ${i + 1} is ${words} words (expected roughly ${minWords}-130)` })
    }
  })

  const wrongDay = findWrongDayReference(combined, viability)
  if (wrongDay && isNight) {
    issues.push({ code: 'wrong_day_reference', detail: `Report says "${wrongDay}" but it's early morning — sunrise is later today (~${viability.riseStr})` })
  }

  if (windDescription) {
    const groundTruthOffshore = /\boffshore\b/i.test(windDescription) && !/\bonshore\b/i.test(windDescription)
    const groundTruthOnshore = /\bonshore\b/i.test(windDescription) && !/\boffshore\b/i.test(windDescription)
    const mentionsOffshore = /\boffshore\b/i.test(combined)
    const mentionsOnshore = /\bonshore\b/i.test(combined)

    if (groundTruthOffshore && mentionsOnshore && !mentionsOffshore) {
      issues.push({ code: 'wind_contradiction', detail: `Ground truth says offshore ("${windDescription}") but report calls the wind onshore` })
    }
    if (groundTruthOnshore && mentionsOffshore && !mentionsOnshore) {
      issues.push({ code: 'wind_contradiction', detail: `Ground truth says onshore ("${windDescription}") but report calls the wind offshore` })
    }
  }

  // The prompt asks for these to be avoided and is measurably ignored — enforcing here
  // is what actually removes them, the same way CROWD_COUNT_PATTERN backs the crowd rule.
  const stockMatches = GATED_STOCK_PATTERNS.flatMap(re => combined.match(re) ?? [])
  if (stockMatches.length > 0) {
    issues.push({
      code: 'stock_phrase',
      detail: `Report leans on stock surf-report phrasing (${stockMatches.map(m => `"${m}"`).join(', ')})`,
    })
  }

  const crowdMatch = combined.match(CROWD_COUNT_PATTERN)
  if (crowdMatch) {
    issues.push({ code: 'fabricated_crowd_count', detail: `Report claims a crowd/headcount with no data to back it ("${crowdMatch[0]}")` })
  }

  const feetMatch = findSizeInFeet(combined)
  if (feetMatch) {
    issues.push({ code: 'size_in_feet', detail: `Report gives the surf size as a number of feet ("${feetMatch}") — describe it on the body scale instead` })
  }

  const orientationMatch = combined.match(RESTATED_ORIENTATION_PATTERN)
  if (orientationMatch) {
    issues.push({ code: 'restated_orientation', detail: `Report restates the spot's cardinal orientation ("${orientationMatch[0]}"), which the reader already knows from the location` })
  }

  if (localDate) {
    const dayMatch = findWrongWeekday(combined, localDate)
    if (dayMatch) {
      issues.push({ code: 'wrong_date', detail: `Report says "${dayMatch}" but today is ${localDate}` })
    }
  }

  return issues
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400'
}

function jsonResponse(data: any, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders }
  })
}

function corsResponse() {
  return new Response(null, { status: 204, headers: corsHeaders })
}

function getLocalTime(timezone: string, now: Date = new Date()): { hour: number; formatted: string; date: string } {
  const local = new Date(now.toLocaleString('en-US', { timeZone: timezone }))
  const hour = local.getHours() + local.getMinutes() / 60
  const formatted = local.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })
  const date = local.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
  return { hour, formatted, date }
}

// Sunrise/sunset via the standard NOAA solar-position approximation (accurate to
// ~1 minute outside polar latitudes). Solar noon is computed in UTC from the date
// and longitude (a location west of its timezone's standard meridian sees solar
// noon *later* in clock time — e.g. Folly Beach, SC is ~20 min west of the Eastern
// meridian), then sunrise/sunset are offset from it by the day's hour angle. The
// previous version assumed solar noon == 12:00 local clock time, which ignored both
// this longitude offset and DST, understating sunrise by up to ~2 hours in summer.
// Returned as real Date instants (not decimal local hours) so any timezone/DST
// conversion happens once, at display time, via formatClockTime.
function getDaylightWindow(lat: number, lon: number, now: Date = new Date()): { rise: Date; set: Date } {
  const utcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const dayOfYear = Math.round((utcMidnight - Date.UTC(now.getUTCFullYear(), 0, 1)) / 86400000)
  const gamma = 2 * Math.PI / 365 * dayOfYear  // fractional year, radians

  // Equation of time (minutes) — corrects for Earth's elliptical orbit and axial tilt
  const eqTime = 229.18 * (0.000075 + 0.001868 * Math.cos(gamma) - 0.032077 * Math.sin(gamma)
    - 0.014615 * Math.cos(2 * gamma) - 0.040849 * Math.sin(2 * gamma))

  // Solar declination (radians)
  const decl = 0.006918 - 0.399912 * Math.cos(gamma) + 0.070257 * Math.sin(gamma)
    - 0.006758 * Math.cos(2 * gamma) + 0.000907 * Math.sin(2 * gamma)
    - 0.002697 * Math.cos(3 * gamma) + 0.00148 * Math.sin(3 * gamma)

  const latRad = lat * Math.PI / 180
  // cos(90.833°) (not cos(90°)) accounts for atmospheric refraction and the sun's
  // apparent radius — the standard "sunrise" definition (top of disk on the horizon).
  const cosHA = Math.cos(90.833 * Math.PI / 180) / (Math.cos(latRad) * Math.cos(decl)) - Math.tan(latRad) * Math.tan(decl)

  if (cosHA > 1) return { rise: new Date(utcMidnight), set: new Date(utcMidnight) }  // polar night — never rises today
  if (cosHA < -1) return { rise: new Date(utcMidnight), set: new Date(utcMidnight + 86400000) }  // midnight sun — never sets today

  const haDeg = Math.acos(cosHA) * 180 / Math.PI  // half-day arc, degrees

  const solarNoonUTC = 720 - 4 * lon - eqTime  // minutes from UTC midnight
  const riseUTC = solarNoonUTC - 4 * haDeg
  const setUTC = solarNoonUTC + 4 * haDeg

  return {
    rise: new Date(utcMidnight + riseUTC * 60000),
    set: new Date(utcMidnight + setUTC * 60000),
  }
}

// Format an instant as a 12-hour clock string in the given timezone (e.g. "7:08 AM")
function formatClockTime(date: Date, timezone: string): string {
  return date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: timezone })
}

// The location's calendar date (YYYY-MM-DD) for an instant, per its own timezone — not UTC.
// getDaylightWindow anchors its math to now's *UTC* calendar date, which silently rolls
// over 4-5 hours before local midnight in US timezones (8 PM EDT is already "tomorrow" in
// UTC). Comparing raw Date instants for "is sunrise today or tomorrow" inherits that skew;
// comparing local date strings doesn't.
function localDateKey(date: Date, timezone: string): string {
  return date.toLocaleDateString('en-CA', { timeZone: timezone })
}

export type SessionViability =
  | { viable: true }
  | { viable: false; reason: 'night'; riseStr: string; minutesToRise: number; isPreDawn: boolean; sunriseIsLaterToday: boolean }
  | { viable: false; reason: 'lightning' }

// Within this many minutes of sunrise, it's "pre-dawn" (sky lightening) rather than "the middle of the night"
const PRE_DAWN_WINDOW_MINUTES = 90

export function getSessionViability(now: Date, lat: number, lon: number, timezone: string, weatherDescription: string): SessionViability {
  if (/thunder|lightning|tropical storm|hurricane/i.test(weatherDescription)) {
    return { viable: false, reason: 'lightning' }
  }
  const { rise, set } = getDaylightWindow(lat, lon, now)
  if (now.getTime() < rise.getTime() || now.getTime() >= set.getTime()) {
    const riseStr = formatClockTime(rise, timezone)
    // Before sunrise, minutesToRise is straightforward. After sunset, the next sunrise
    // is tomorrow's — approximate it as today's sunrise time, 24h later.
    const nextRise = now.getTime() < rise.getTime() ? rise : new Date(rise.getTime() + 86400000)
    const minutesToRise = Math.round((nextRise.getTime() - now.getTime()) / 60000)
    // Whether that next sunrise falls on the viewer's local "today" or "tomorrow" —
    // compared by local calendar date, not raw instants (see localDateKey).
    const sunriseIsLaterToday = localDateKey(nextRise, timezone) === localDateKey(now, timezone)
    return { viable: false, reason: 'night', riseStr, minutesToRise, isPreDawn: minutesToRise <= PRE_DAWN_WINDOW_MINUTES, sunriseIsLaterToday }
  }
  return { viable: true }
}

function getCompassDirection(degrees: number): string {
  const directions = ['North', 'NNE', 'NE', 'ENE', 'East', 'ESE', 'SE', 'SSE',
    'South', 'SSW', 'SW', 'WSW', 'West', 'WNW', 'NW', 'NNW']
  const index = Math.round(degrees / 22.5) % 16
  return directions[index]
}

/**
 * Wave size, translated for humans.
 *
 * `details.wave_height_ft` is significant wave height (Hs) measured offshore — NOT the
 * height of the wave face a surfer rides, which is reliably larger. /api/surfability now
 * supplies `face_height_ft` and `size_descriptor` alongside it; this reads those when
 * present and recomputes them otherwise, so an older payload never leaves us describing
 * Hs as though it were the face.
 *
 * Source of truth for the conversion is src/app/lib/waveSize.ts in the Next.js app. This
 * service deploys separately (its own Docker image, base dir /bun-service) and cannot
 * import from it, so the fallback below is a deliberate mirror — keep the two in step.
 */
export function waveSizeOf(surfData: any): { faceHeightFt: number; descriptor: string } {
  const d = surfData?.details ?? {}
  if (typeof d.face_height_ft === 'number' && typeof d.size_descriptor === 'string') {
    return { faceHeightFt: d.face_height_ft, descriptor: d.size_descriptor }
  }

  const hs = typeof d.wave_height_ft === 'number' ? d.wave_height_ft : 0
  const period = typeof d.wave_period_sec === 'number' && d.wave_period_sec > 0 ? d.wave_period_sec : 8
  if (!(hs > 0)) return { faceHeightFt: 0, descriptor: 'flat' }

  const shoaling = period <= 6 ? 1.05 : period >= 16 ? 1.25 : 1.05 + ((period - 6) / 10) * 0.2
  const face = Math.round(hs * 1.27 * shoaling * 2) / 2

  const bands: Array<[number, string]> = [
    [1, 'flat'],
    [2, 'ankle to knee high'],
    [3, 'knee to waist high'],
    [4, 'waist to chest high'],
    [5, 'chest to shoulder high'],
    [6.5, 'shoulder to head high'],
    [8, 'overhead'],
    [12, 'well overhead'],
    [18, 'double overhead'],
  ]
  for (const [max, label] of bands) {
    if (face < max) return { faceHeightFt: face, descriptor: label }
  }
  return { faceHeightFt: face, descriptor: 'triple overhead or bigger' }
}

function getBoardTypeRecommendation(faceHeightFt: number): string {
  if (faceHeightFt >= 5.5) return 'Shortboard recommended'
  if (faceHeightFt >= 3.5) return 'Shortboard or funboard'
  return 'Longboard recommended'
}

function getFallbackTimingAdvice(tideState: string, viability: SessionViability): string {
  if (!viability.viable) {
    if (viability.reason === 'lightning') return 'Wait for the storm to clear completely before considering paddling out'
    if (viability.isPreDawn) return `Check back once it's light (~${viability.riseStr}) for an accurate read on conditions`
    return viability.sunriseIsLaterToday
      ? `Check back later this morning (~${viability.riseStr}) for an accurate read on conditions`
      : `Check back tomorrow morning (~${viability.riseStr}) for an accurate read on conditions`
  }
  if (tideState.includes('Rising')) return 'Session now — rising tide tends to clean up the waves'
  if (tideState.includes('Falling')) return 'Go sooner rather than later — falling tide can get shallow over the sandbars'
  if (tideState.includes('Low')) return 'Wait for the tide to come up a bit for better shape'
  return 'Mid to outgoing tide usually favours the local breaks — check tide charts for timing'
}

// Mirrors SpotFeature/SpotShinesCondition/ShinesWhenData/pickEarnedSpotFeatures in
// src/app/lib/locations.ts — this service deploys separately and can't import from
// src/, so it carries its own copy of the shape and the matching logic (not the data,
// which arrives per-request from the Next.js app; eval/harness.ts carries its own copy
// of the data for its hardcoded scenarios).
export interface SpotFeature {
  archetype: string;
  examples: string[];
  shinesWhen: string;
  shinesWhenConditions?: SpotShinesCondition[];
}

export interface SpotShinesCondition {
  swellFrom?: string[];
  minWaveHeightFt?: number;
  maxWaveHeightFt?: number;
  minPeriodSec?: number;
  maxPeriodSec?: number;
  tideIncludes?: string[];
  wind?: 'onshore' | 'offshore';
}

export interface ShinesWhenData {
  swellDirectionCompass: string;
  windDirectionDescription: string;
  waveHeightFt: number;
  wavePeriodSec: number;
  tideState: string;
}

function matchesCondition(condition: SpotShinesCondition, data: ShinesWhenData): boolean {
  if (condition.swellFrom && !condition.swellFrom.includes(data.swellDirectionCompass)) return false
  if (condition.minWaveHeightFt !== undefined && data.waveHeightFt < condition.minWaveHeightFt) return false
  if (condition.maxWaveHeightFt !== undefined && data.waveHeightFt > condition.maxWaveHeightFt) return false
  if (condition.minPeriodSec !== undefined && data.wavePeriodSec < condition.minPeriodSec) return false
  if (condition.maxPeriodSec !== undefined && data.wavePeriodSec > condition.maxPeriodSec) return false
  if (condition.tideIncludes && !condition.tideIncludes.some(t => data.tideState.includes(t))) return false
  if (condition.wind && !data.windDirectionDescription.toLowerCase().includes(condition.wind)) return false
  return true
}

// Which spotFeatures are genuinely earned by today's real data, for the deterministic
// (non-AI) fallback report. An archetype with no shinesWhenConditions is always
// eligible; one with conditions is eligible only when at least one OR'd group matches.
// Can return an empty array — the honest answer when nothing is earned is to name no
// spot, not to guess one by array position.
export function pickEarnedSpotFeatures(spotFeatures: SpotFeature[], data: ShinesWhenData): SpotFeature[] {
  return spotFeatures.filter(f =>
    !f.shinesWhenConditions?.length || f.shinesWhenConditions.some(c => matchesCondition(c, data))
  )
}

// Several examples per archetype are often genuinely interchangeable — pick one at
// random per call (like pickOpeningAngle below) rather than always showing examples[0],
// so the report doesn't repeatedly name the same beach just because it's listed first.
function pickExample(examples: string[]): string {
  return examples[Math.floor(Math.random() * examples.length)] ?? examples[0]!
}

function shinesWhenDataFrom(surfData: any): ShinesWhenData {
  return {
    swellDirectionCompass: surfData.details.swell_direction_compass,
    windDirectionDescription: surfData.details.wind_direction_description,
    waveHeightFt: surfData.details.wave_height_ft,
    wavePeriodSec: surfData.details.wave_period_sec,
    tideState: surfData.details.tide_state,
  }
}

export interface LocationContext {
  locationName: string;
  localKnowledge: string;
  voiceDescriptor: string;
  spotFeatures: SpotFeature[];
  lat: number;
  lon: number;
  timezone: string;
}

// Rotated per call (not per data) so two reports built from identical conditions —
// same spot two days running, or different spots in the same batch — don't land on
// the same lead sentence just because the underlying data is the same.
const OPENING_ANGLES = [
  'Lead with the verdict — worth paddling out or not — then explain why. Save the conditions breakdown for after.',
  'Lead with what today demands from a surfer (board choice, positioning, patience) rather than a conditions recap.',
  'Lead with the overall vibe the conditions set — loose, punchy, sloppy, whatever fits — then work back to what is driving it.',
  'Lead by naming the specific spot that matters most today and what is actually happening there.',
  'Lead with a direct, second-person line about what paddling out would feel like in the first few minutes.',
  'Lead with how today compares to what this spot normally does, using your local knowledge — not a plain conditions list.',
  'Lead with whichever single factor (wind, period, or tide) is doing the most work today and build outward from it.',
  'Lead with a blunt, one-line gut check on the swell before any analysis.',
]

function pickOpeningAngle(): string {
  return OPENING_ANGLES[Math.floor(Math.random() * OPENING_ANGLES.length)]!
}

// OPENING_ANGLES rotates the first sentence and demonstrably works — across 179 eval
// reports no opening recurred more than 13 times. The body then reconverged anyway: the
// six most common beat orders all ended "... tide -> water temp -> verdict", and a third
// of all reports used some "tide is (working) in your favor" frame, at the same rate on
// genuinely different conditions as on identical ones. The cause was paragraph 1's own
// spec, which enumerated the factors to cover and so prescribed the order to cover them
// in. These rotate the SHAPE of the body the way OPENING_ANGLES rotates its first line.
const REPORT_SHAPES = [
  'Cover the factors in descending order of how much they matter today, and stop once you run out of ones that genuinely matter. Do not sweep every factor for completeness.',
  'Pick the two factors doing the most work today and go deep on those two alone. Leave the others out entirely.',
  'Build the paragraph around a single contrast — what is working set against what is not — rather than a survey of conditions.',
  'Describe it as a sequence in time: what the first ten minutes in the water feel like, then what shifts as the tide moves.',
  'Anchor everything to one comparison — how today measures up against what this spot normally does — and raise a factor only where it explains the gap.',
  'Lead with the limiting factor, the single thing capping how good today gets, and treat every other detail as subordinate to it.',
  'Skip the conditions survey almost entirely: describe what kind of session is on offer and what a surfer would have to do to get the most out of it.',
  'Work outward from the water itself — what the waves are actually doing as they break — and bring in wind, tide or temperature only where they explain what you just described.',
]

function pickReportShape(): string {
  return REPORT_SHAPES[Math.floor(Math.random() * REPORT_SHAPES.length)]!
}

export function createDetailedSurfPrompt(surfData: any, ctx: LocationContext, now: Date = new Date()): string {
  const windMph = Math.round(surfData.details.wind_speed_kts * 1.15078)
  const waveSize = waveSizeOf(surfData)
  const swellDirection = getCompassDirection(surfData.details.swell_direction_deg)
  const windDirection = getCompassDirection(surfData.details.wind_direction_deg)
  const windOnshoreOffshore = surfData.details.wind_direction_description ?? null
  const { formatted: localTime, date: localDate } = getLocalTime(ctx.timezone, now)
  const viability = getSessionViability(now, ctx.lat, ctx.lon, ctx.timezone, surfData.weather.weather_description)

  const viabilityNote = viability.viable
    ? 'Surfable now'
    : viability.reason === 'lightning'
      ? 'NOT SURFABLE — thunderstorm/lightning activity'
      : `NOT SURFABLE NOW — ${viability.isPreDawn ? 'pre-dawn, still dark' : viability.sunriseIsLaterToday ? 'early morning, still dark' : 'nighttime'} (light returns ~${viability.riseStr})`

  const viabilityInstructions = viability.viable ? '' : viability.reason === 'lightning'
    ? `
IMPORTANT — SAFETY OVERRIDE:
There is active lightning or thunderstorm activity. This overrides everything else.
- Lead paragraph 1 with a clear, direct safety warning: the ocean is UNSAFE during electrical activity. No hedging.
- Paragraph 2 should describe what conditions will look like once the storm clears, and when to check back.
- timingAdvice must tell the user to wait until the storm passes before considering the water.`
    : (() => {
        const checkBackPhrase = viability.sunriseIsLaterToday
          ? `later this morning, around ${viability.riseStr}`
          : `tomorrow morning, around ${viability.riseStr}`
        return viability.isPreDawn
        ? `
IMPORTANT — TIMING OVERRIDE:
It is currently pre-dawn (still dark, but sunrise is only ~${viability.minutesToRise} minutes away at ${viability.riseStr}). This is NOT "the middle of the night" — do not use that phrase or imply it's late-night. Say it's early morning / not light enough yet / sunrise is close.
- Do NOT attempt to describe or predict conditions once it's light — you have no forecast data, only a current snapshot that may not hold once the sun's up.
- Do not explain or dwell on why surfing isn't happening right now (nobody's out, it's too dark, etc.) — that's self-evident. State it in passing and move on.
- Paragraph 1 is the ONLY place to describe conditions: one concise read of the current snapshot (size, wind, tide), noting briefly that it's still too dark to go. Do not repeat this assessment in paragraph 2.
- Paragraph 2: one short line pointing to ${checkBackPhrase} for an accurate read. Don't restate the conditions you just gave, and don't claim they'll "look promising" or "hold" — you don't know that yet.
- timingAdvice: reference ${viability.riseStr} specifically, not a vague "check back later".`
        : `
IMPORTANT — TIMING OVERRIDE:
It is currently ${viability.sunriseIsLaterToday ? 'early morning, before first light' : 'nighttime'} — too dark to surf. Sunrise is ${checkBackPhrase}.
- Do NOT attempt to describe or predict conditions once it's light — you have no forecast data, only a current snapshot that may not hold once the sun's up.
- Do not explain or dwell on why surfing isn't happening right now (nobody's out, waiting for a wave that's not coming, etc.) — that's self-evident. State it in passing and move on.
- Paragraph 1 is the ONLY place to describe conditions: one concise read of the current snapshot (size, wind, tide). Do not repeat this assessment in paragraph 2.
- Paragraph 2: one short line pointing to ${checkBackPhrase} for an accurate read. Don't restate the conditions you just gave, and don't claim they'll "look promising" or "hold" — you don't know that yet.${viability.sunriseIsLaterToday ? ' It is already past midnight: never say "tonight" or "tomorrow" — the next light is later today.' : ''}
- timingAdvice: reference ${viability.riseStr} and whether that's later today or tomorrow morning — not a bare "check back tomorrow".`
      })()

  const daylight = getDaylightWindow(ctx.lat, ctx.lon, now)
  const sunriseStr = formatClockTime(daylight.rise, ctx.timezone)
  const sunsetStr = formatClockTime(daylight.set, ctx.timezone)

  const nextTideStr = (() => {
    const nh = surfData.tides?.next_high
    const nl = surfData.tides?.next_low
    if (nh && nl) {
      const nextIsHigh = new Date(nh.timestamp) < new Date(nl.timestamp)
      return nextIsHigh
        ? `next high at ${nh.time} (${nh.height}ft)`
        : `next low at ${nl.time} (${nl.height}ft)`
    }
    if (nh) return `next high at ${nh.time} (${nh.height}ft)`
    if (nl) return `next low at ${nl.time} (${nl.height}ft)`
    return null
  })()

  return `You are a ${ctx.voiceDescriptor}. Write a 2-paragraph surf report for ${ctx.locationName}. Be honest — don't oversell poor surf.

LOCAL KNOWLEDGE FOR THIS SPOT:
${ctx.localKnowledge}

GEOGRAPHIC SETUPS AT THIS LOCATION:
${ctx.spotFeatures.map(f => `• ${f.archetype} (e.g. ${pickExample(f.examples)}) — shines when: ${f.shinesWhen}`).join('\n')}

CURRENT CONDITIONS (raw data — reference in your own words):
• Surf Size: ${waveSize.descriptor} (this is the size to describe to the reader)
• Wave Period: ${surfData.details.wave_period_sec} seconds
• Swell Direction: ${surfData.details.swell_direction_deg}° (${swellDirection})
• Wind: ${windMph} mph ${windDirection}${windOnshoreOffshore ? `
• Wind Effect (ground truth, already calculated from this coast's orientation — use this label as-is, do not recompute or contradict it from local knowledge or the compass direction): ${windOnshoreOffshore}` : ''}
• Tide: ${surfData.details.tide_state} (${surfData.details.tide_height_ft}ft${nextTideStr ? ` — ${nextTideStr}` : ''})
• Water Temp: ${surfData.weather.water_temperature_f}°F
• Weather: ${surfData.weather.weather_description}
• Overall Score: ${surfData.score}/100
• Local Date: ${localDate}
• Local Time: ${localTime}
• Daylight Window: sunrise ~${sunriseStr}, sunset ~${sunsetStr} — nobody surfs before sunrise or after sunset
• Session Status: ${viabilityNote}
${viabilityInstructions}
NOTE: Do not restate raw figures verbatim in prose (wave height, period, temperature, wind speed, etc.) — interpret and contextualise what they mean for the surf experience instead.
NOTE ON SIZE: Describe the surf on the body scale given in Surf Size, or your own natural equivalent — never as a number of feet.
NOTE: Do not state any date, day-of-week, season, or "time of year" framing, and do not claim conditions are typical/atypical for the season — unless it is directly supported by the data given above. If you reference the day or date, it must match Local Date exactly.
NOTE: You have no data on who is in the water. Never state or imply a headcount ("a dozen heads out", "a few guys", "empty lineup") or describe specific surfers — you cannot observe this and would be inventing it.
NOTE: LOCAL KNOWLEDGE opens with this spot's cardinal orientation so you can reason about which swell and wind directions work here. Don't restate it to the reader ("for this east-facing beach") — it's implied by the location.

AVOID STOCK PHRASES: Don't reach for worn-out crutches like ${STOCK_PHRASES.map(p => `"${p}"`).join(', ')} — find your own words each time, specific to today's conditions.
THIS CALL'S ANGLE: ${pickOpeningAngle()}

WRITE 2 SHORT PARAGRAPHS, totaling roughly 100-160 words (not padded to hit that number — shorter is fine if the conditions don't need more words to describe; vary sentence count and length naturally). This report renders in large type on a phone screen, so every sentence has to earn its place — cut anything that only restates or decorates a point you've already made.

**Paragraph 1 - Conditions Analysis** (~50-90 words):
Open using THIS CALL'S ANGLE above, then organise what follows according to THIS CALL'S SHAPE below. Explain what today's conditions actually mean for surf quality at this specific spot — the character of the waves, whether they'll have power or be mushy — using your local knowledge of this break to make it specific and accurate. For the onshore/offshore effect, use the Wind Effect label given above.
THIS CALL'S SHAPE: ${pickReportShape()}
There is no required running order here and no checklist to complete. A factor that doesn't change what the surfer should expect today belongs out of the report entirely, not mentioned in passing — water temperature in particular is worth raising only when it changes what someone would wear.

**Paragraph 2 - Verdict & Move** (~50-80 words):
Move forward, don't repeat — the reader already has paragraph 1's conditions read, so don't re-explain it in different words. If THIS CALL'S ANGLE already did paragraph 2's usual job inside paragraph 1 (it already gave the verdict, or already named a spot), do not say that again here — pivot to genuinely new ground instead: a practical detail paragraph 1 didn't cover, like positioning, gear, timing specifics, or what would change the call.

For where to go: weigh today's actual wind/swell/tide/size against the GEOGRAPHIC SETUPS above. Recommend ONE setup — named via its example spot — only when today's conditions genuinely match its "shines when" condition, and hedge it like a suggestion, not a verdict: "maybe try a channel setup like X, it tends to hold up in conditions like today's" rather than "head to X." The named spot is one illustration of that setup, not the only correct answer — don't imply it's uniquely superior to every other beach nearby. If today's conditions don't clearly favor one setup over the others, say so plainly — a few options would work about the same today — rather than forcing a confident pick you can't actually back up. Mention overall vibe only if it changes the call. Close with the honest bottom line — worth paddling out or not — and a timing window if one actually matters.
When you name a "best window" or point to a future tide change (next high/low), only ever recommend a time inside the Daylight Window above — never suggest waiting for a tide, or paddling out, after sunset or before sunrise. If the next favorable tide falls outside daylight hours, say plainly that today's window is what's in front of you right now (or already closed for the day) rather than pointing the reader at an after-dark tide change as if it were a real option.

TONE: ${ctx.voiceDescriptor}. Use some surf slang but keep it readable.`
}

// Shared across every tier so the three report shapes below (primary model, secondary
// model, deterministic template) can't drift from each other field-by-field.
function reportConditions(surfData: any) {
  return {
    wave_height_ft: surfData.details.wave_height_ft,
    face_height_ft: waveSizeOf(surfData).faceHeightFt,
    size_descriptor: waveSizeOf(surfData).descriptor,
    wave_period_sec: surfData.details.wave_period_sec,
    wind_speed_kts: surfData.details.wind_speed_kts,
    wind_direction_deg: surfData.details.wind_direction_deg,
    tide_state: surfData.details.tide_state,
    weather_description: surfData.weather.weather_description,
    surfability_score: surfData.score,
    swell_direction_deg: surfData.details.swell_direction_deg,
    swell_direction_compass: surfData.details.swell_direction_compass,
    swell_direction_text: surfData.details.swell_direction_text,
    swell_direction_description: surfData.details.swell_direction_description,
    wind_direction_compass: surfData.details.wind_direction_compass,
    wind_direction_text: surfData.details.wind_direction_text,
    wind_direction_description: surfData.details.wind_direction_description,
    tide_height_ft: surfData.details.tide_height_ft,
    water_temperature_c: surfData.weather.water_temperature_c,
    water_temperature_f: surfData.weather.water_temperature_f,
    air_temperature_c: surfData.weather.air_temperature_c,
    air_temperature_f: surfData.weather.air_temperature_f
  }
}

// Model tiers, tried in order. Anthropic is primary; OpenAI is a same-shape secondary
// so a single provider outage doesn't drop straight to the hardcoded template. Each
// tier's output is schema-validated by Output.object AND fact-checked by
// validateReportText — either failure moves to the next tier.
//
// Neither tier takes a temperature: Claude Haiku 5.5 and GPT-6 both reject sampling
// parameters (the providers drop one with a warning). Both get constrained decoding for
// the schema — Anthropic through `output_config.format` (before that, Haiku 5.5 leaked
// tool-call markup into the nested `recommendations` object in 2 of 10 eval reports),
// OpenAI through a strict `json_schema` on the Responses API.
//
// Reasoning is set per tier, deliberately:
// - Haiku 5.5 runs adaptive thinking by default, and once the schema stopped being a forced
//   tool call it spent the whole 800-token budget thinking and returned nothing. It never
//   thought on the old forced-tool path either, so 'none' keeps the behaviour it was
//   evaluated with.
// - gpt-6-luna was stuck at 'none' on the old chat-completions path. Measured over a
//   secondary-only eval each way, 'low' obeyed the night override that 'none' ignored
//   (it described a session at 2am) and picked the setup whose shinesWhen conditions
//   matched where 'none' hedged, for ~2x output tokens and ~7s instead of ~4s per call.
//   The secondary mostly runs inside the cron, and often to repair a rejected primary
//   report, so following instructions is worth more than the latency. Reasoning counts
//   toward maxOutputTokens, hence the larger budget; summaries are never read.
//
// Every tier has a hard timeout (it covers the SDK's own retries). Without one, a request
// that never answers holds the whole ladder — and the cron run — open indefinitely instead
// of falling through: an eval run sat for 12 minutes on a gpt-6-luna call that never
// returned. 20s is 2-3x the slowest call observed on either tier.
const TIER_TIMEOUT_MS = 20_000

type GenerateTextOptions = Parameters<typeof generateText>[0]

export interface ModelTier extends Pick<GenerateTextOptions, 'maxOutputTokens' | 'reasoning' | 'providerOptions' | 'timeout'> {
  backend: string
  modelId: string
  model: LanguageModel
}

export const MODEL_TIERS: readonly ModelTier[] = [
  {
    backend: 'anthropic-primary',
    modelId: 'claude-haiku-5-5',
    model: anthropic('claude-haiku-5-5'),
    maxOutputTokens: 800,
    reasoning: 'none',
    timeout: { totalMs: TIER_TIMEOUT_MS },
  },
  {
    backend: 'openai-secondary',
    modelId: 'gpt-6-luna',
    model: openai('gpt-6-luna'),
    maxOutputTokens: 2000,
    reasoning: 'low',
    providerOptions: { openai: { reasoningSummary: null } },
    timeout: { totalMs: TIER_TIMEOUT_MS },
  },
]

// A tier the API refused outright (4xx other than rate limiting) is a configuration bug —
// a parameter the model no longer accepts, a retired model id — not bad luck. The ladder
// hides it in production by falling through to the next tier, so it's recorded here for the
// eval harness to fail on. Both model upgrades hit exactly this and still passed the eval.
export interface TierError { backend: string; status: number | null; message: string }
export interface TierRejection { backend: string; issues: ReportValidationIssue[] }

// A retryable failure (429/5xx) that exhausts the SDK's retries arrives wrapped in a
// RetryError, which carries no status of its own — read it off the last attempt.
export function tierErrorFrom(backend: string, error: unknown): TierError {
  const apiError = RetryError.isInstance(error) ? error.lastError : error
  const status = APICallError.isInstance(apiError) ? apiError.statusCode ?? null : null
  return { backend, status, message: error instanceof Error ? error.message : String(error) }
}

export function isConfigurationError(e: TierError): boolean {
  return e.status !== null && e.status >= 400 && e.status < 500 && e.status !== 429
}

export async function generateDetailedSurfReport(
  surfData: any,
  ctx: LocationContext,
  now: Date = new Date(),
  tiers: readonly ModelTier[] = MODEL_TIERS,
) {
  console.log(`🤖 Generating surf report for ${ctx.locationName}...`)

  const prompt = createDetailedSurfPrompt(surfData, ctx, now)
  const windDescription: string | null = surfData.details.wind_direction_description ?? null
  // Same string the prompt shows as Local Date, so the gate and the prompt agree on
  // what "today" is even across a timezone or DST boundary.
  const localDate = getLocalTime(ctx.timezone, now).date
  const viability = getSessionViability(now, ctx.lat, ctx.lon, ctx.timezone, surfData.weather.weather_description)

  let lastIssues: ReportValidationIssue[] = []
  let lastError: unknown = null
  const tierErrors: TierError[] = []
  // Tiers that answered but failed validateReportText. Together with tierErrors this says
  // why every tier ahead of the winner lost — which the eval reports as the win rate.
  const tierRejections: TierRejection[] = []

  for (const tier of tiers) {
    try {
      // Retrying with the byte-identical prompt wastes the tier: the next model has no
      // idea why the last one was rejected and is free to trip the same rule (observed —
      // Haiku's "get your feet wet" was followed by gpt-4o-mini's "quick and choppy",
      // dropping a report to the deterministic template). Feed the failure back instead.
      const tierPrompt = lastIssues.length === 0 ? prompt : `${prompt}

A PREVIOUS ATTEMPT AT THIS REPORT WAS REJECTED. Fix these specific problems, and do not reintroduce them:
${lastIssues.map(i => `- ${i.detail}`).join('\n')}`

      const startedAt = Date.now()
      const { output: aiResponse, usage } = await generateText({
        model: tier.model,
        output: Output.object({ schema: surfReportSchema }),
        prompt: tierPrompt,
        maxOutputTokens: tier.maxOutputTokens,
        reasoning: tier.reasoning,
        providerOptions: tier.providerOptions,
        timeout: tier.timeout,
      })

      const issues = validateReportText(
        [aiResponse.conditionsAnalysis, aiResponse.recommendationsAndOutlook],
        windDescription,
        localDate,
        viability
      )

      if (issues.length > 0) {
        console.warn(`⚠️ ${tier.backend} output failed validation for ${ctx.locationName}: ${issues.map(i => i.detail).join('; ')}`)
        lastIssues = issues
        tierRejections.push({ backend: tier.backend, issues })
        continue
      }

      const fullReport = [aiResponse.conditionsAnalysis, aiResponse.recommendationsAndOutlook].join('\n\n')
      console.log(`✅ ${tier.backend} generated report for ${ctx.locationName} (${fullReport.split(' ').length} words)`)

      return {
        id: `surf_${ctx.locationName.replace(/[^a-z0-9]/gi, '_').toLowerCase()}_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        timestamp: new Date().toISOString(),
        location: surfData.locationSlug ?? surfData.location,
        report: fullReport,
        conditions: reportConditions(surfData),
        recommendations: {
          board_type: aiResponse.recommendations.boardType,
          wetsuit_thickness: aiResponse.recommendations.wetsuitThickness ?? undefined,
          skill_level: aiResponse.recommendations.skillLevel,
          best_spots: aiResponse.recommendations.bestSpots,
          timing_advice: aiResponse.recommendations.timingAdvice
        },
        cached_until: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
        generation_meta: {
          backend: tier.backend,
          model: tier.modelId,
          report_length: fullReport.length,
          word_count: fullReport.split(' ').length,
          paragraphs: 2,
          prompt_version: '3.3',
          validation_issues: [] as string[],
          tier_errors: tierErrors,
          tier_rejections: tierRejections,
          // The winning call only — what this report cost, not what the ladder did to get here.
          latency_ms: Date.now() - startedAt,
          input_tokens: usage.inputTokens,
          output_tokens: usage.outputTokens,
          reasoning_tokens: usage.outputTokenDetails.reasoningTokens,
        }
      }

    } catch (error) {
      console.error(`❌ ${tier.backend} generation failed for ${ctx.locationName}:`, error)
      lastError = error
      tierErrors.push(tierErrorFrom(tier.backend, error))
    }
  }

  // Every model tier either errored or failed fact-checking — fall back to the
  // deterministic template. Still built from the same live, validated surf data.
  console.error(
    `❌ All AI tiers exhausted for ${ctx.locationName}, using deterministic fallback.` +
    (lastIssues.length ? ` Last validation issues: ${lastIssues.map(i => i.detail).join('; ')}.` : '') +
    (lastError ? ` Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}` : '')
  )

  const windMph = Math.round(surfData.details.wind_speed_kts * 1.15078)
  const fallbackReport = createEnhancedFallbackReport(surfData, windMph, ctx, viability)

  return {
    id: `surf_fallback_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    timestamp: new Date().toISOString(),
    location: surfData.locationSlug ?? surfData.location,
    report: fallbackReport,
    conditions: reportConditions(surfData),
    recommendations: {
      board_type: getBoardTypeRecommendation(waveSizeOf(surfData).faceHeightFt),
      wetsuit_thickness: surfData.weather.water_temperature_f < 65 ? '3/2mm'
        : surfData.weather.water_temperature_f < 72 ? 'Spring suit'
        : undefined,
      skill_level: surfData.score >= 65 ? 'intermediate' : 'beginner',
      best_spots: pickEarnedSpotFeatures(ctx.spotFeatures, shinesWhenDataFrom(surfData)).map(f => pickExample(f.examples)),
      timing_advice: getFallbackTimingAdvice(surfData.details.tide_state, viability)
    },
    cached_until: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
    generation_meta: {
      backend: 'bun-fallback',
      model: 'hardcoded',
      report_length: fallbackReport.length,
      word_count: fallbackReport.split(' ').length,
      paragraphs: 2,
      prompt_version: '3.3',
      validation_issues: lastIssues.map(i => i.detail),
      tier_errors: tierErrors,
      tier_rejections: tierRejections,
    }
  }
}

function createEnhancedFallbackReport(surfData: any, windMph: number, ctx: LocationContext, viability: SessionViability): string {
  if (!viability.viable) {
    if (viability.reason === 'lightning') {
      const p1 = `Lightning and thunderstorm activity means the ocean is unsafe right now — stay out of the water. No surf session is worth the risk during an electrical storm.`
      const p2 = `Keep an eye on the radar and check back once the storm fully clears. The ${waveSizeOf(surfData).descriptor} swell at ${surfData.details.wave_period_sec}s should still be around once it's safe to paddle out.`
      return `${p1}\n\n${p2}`
    }
    // Body scale, not feet — wave_height_ft is offshore Hs, not the face a surfer rides.
    const nightSize = waveSizeOf(surfData).descriptor
    const checkBackPhrase = viability.sunriseIsLaterToday
      ? `later this morning (~${viability.riseStr})`
      : `tomorrow morning (~${viability.riseStr})`
    const p1 = `Too dark to surf at ${ctx.locationName} right now — sunrise is ${checkBackPhrase}. Current snapshot: ${nightSize} waves at ${surfData.details.wave_period_sec}s from the ${surfData.details.swell_direction_compass || 'east'} with ${windMph} mph ${surfData.details.wind_direction_compass || 'variable'} winds.`
    const p2 = `Check back ${checkBackPhrase} for an accurate read — this snapshot won't necessarily hold once it's light.`
    return `${p1}\n\n${p2}`
  }

  const condition = surfData.score >= 70 ? 'good' : surfData.score >= 50 ? 'fair' : 'poor'
  // Body scale, not feet — wave_height_ft is offshore Hs, not the face a surfer rides.
  const waveDesc = waveSizeOf(surfData).descriptor
  // Drop the clause entirely when the compass is missing rather than printing a literal
  // "unknown direction" at the reader — an absent field is not a fact worth reporting.
  const swellCompass = surfData.details.swell_direction_compass
  const swellClause = swellCompass ? ` coming from the ${swellCompass}` : ''
  const windCompass = surfData.details.wind_direction_compass || 'variable'

  // Only name a spot when today's real data actually earns it (matches its
  // shinesWhenConditions, or it's unconditional) — guessing by array position is exactly
  // the dishonest "overconfident beach pick" this mechanism replaces.
  const earned = pickEarnedSpotFeatures(ctx.spotFeatures, shinesWhenDataFrom(surfData))
  const primarySpot = earned[0] ? pickExample(earned[0].examples) : undefined

  const paragraph1 = `${ctx.locationName} surf check shows ${waveDesc} waves at ${surfData.details.wave_period_sec} seconds${swellClause}, delivering ${surfData.details.wave_period_sec >= 10 ? 'decent power with some nice long rides' : 'quicker, choppier waves with less power'}. Wind is ${windMph} mph from the ${windCompass} which ${windMph < 10 ? 'is light enough for clean, glassy conditions' : 'is creating some texture and bump on the water'}. Tide is ${surfData.details.tide_state.toLowerCase()} at ${surfData.details.tide_height_ft}ft and water temp is ${surfData.weather.water_temperature_f}°F.`

  const tideNote = surfData.details.tide_state.includes('Rising')
    ? 'Tide is rising which often cleans things up — worth getting out sooner'
    : surfData.details.tide_state.includes('Falling')
    ? 'Falling tide can expose more sandbar sections, but watch for shallow spots'
    : surfData.details.tide_state.includes('Low')
    ? 'Low tide means shallower bars — check for exposed sections before paddling out'
    : 'High tide will keep things deeper and a bit mushier'

  // Avoids GATED_STOCK_PHRASES too — it would be incoherent to reject a phrase from the
  // models and then ship it ourselves when every tier fails.
  const verdict = condition === 'good' ? 'Definitely a day to get out there!'
    : condition === 'fair' ? 'Surfable if you need your wave fix.'
    : 'Might be better for a beach walk, but conditions can change quickly.'

  const spotNote = primarySpot ? `${primarySpot} is worth checking.` : `No single spot clearly stands out today — worth checking a few stretches.`

  return `${paragraph1}\n\n${spotNote} ${tideNote}. ${verdict}`
}

export async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url)
  const method = req.method

  console.log(`${method} ${url.pathname}`)

  if (method === 'OPTIONS') return corsResponse()

  if (method === 'GET' && url.pathname === '/health') {
    return jsonResponse({
      status: 'ok',
      service: 'Swells',
      timestamp: new Date().toISOString(),
      runtime: 'Bun',
      version: Bun.version,
      features: ['multi-location', 'detailed-reports', 'session-viability', 'local-knowledge']
    })
  }

  if (method === 'POST' && url.pathname === '/generate-surf-report') {
    try {
      const body = await req.json()
      const { surfData, apiKey, localKnowledge, voiceDescriptor, spotFeatures, locationName, lat, lon, timezone } = body

      if (apiKey !== process.env.API_SECRET) {
        return jsonResponse({ error: 'Unauthorized' }, 401)
      }
      if (!surfData) {
        return jsonResponse({ error: 'Missing surf data' }, 400)
      }

      const ctx: LocationContext = {
        locationName: locationName ?? surfData.location ?? 'Unknown',
        localKnowledge: localKnowledge ?? '',
        voiceDescriptor: voiceDescriptor ?? 'experienced surf forecaster',
        spotFeatures: spotFeatures ?? [],
        lat: lat ?? 30,
        lon: lon ?? -81,
        timezone: timezone ?? 'America/New_York',
      }

      const report = await generateDetailedSurfReport(surfData, ctx)

      return jsonResponse({
        success: true,
        report,
        performance: { backend: 'bun-multi-location', runtime: 'bun' }
      })

    } catch (error) {
      console.error('❌ Generate endpoint failed:', error)
      return jsonResponse({
        success: false,
        error: 'Generation failed',
        details: error instanceof Error ? error.message : String(error)
      }, 500)
    }
  }

  if (method === 'POST' && url.pathname === '/cron/generate-fresh-report') {
    try {
      const body = await req.json()
      const {
        cronSecret, vercelUrl,
        locationSlug, locationName, localKnowledge, voiceDescriptor, spotFeatures, lat, lon, timezone
      } = body

      if (cronSecret !== process.env.CRON_SECRET) {
        return jsonResponse({ error: 'Unauthorized' }, 401)
      }

      const slug = locationSlug ?? 'st-augustine'
      const ctx: LocationContext = {
        locationName: locationName ?? slug,
        localKnowledge: localKnowledge ?? '',
        voiceDescriptor: voiceDescriptor ?? 'experienced surf forecaster',
        spotFeatures: spotFeatures ?? [],
        lat: lat ?? 30,
        lon: lon ?? -81,
        timezone: timezone ?? 'America/New_York',
      }

      console.log(`🌊 Fetching surf data for ${ctx.locationName}...`)
      const surfDataResponse = await fetch(`${vercelUrl}/api/surfability?location=${slug}`)

      if (!surfDataResponse.ok) {
        throw new Error(`Surf data failed: ${surfDataResponse.status}`)
      }

      const surfData = await surfDataResponse.json()
      console.log(`📊 Got surf data for ${ctx.locationName}: ${surfData.details?.wave_height_ft}ft`)

      const report = await generateDetailedSurfReport(surfData, ctx)
      console.log(`✅ Report generated: ${report.id} (${report.generation_meta.word_count} words)`)

      try {
        const saveResponse = await fetch(`${vercelUrl}/api/admin/save-report`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${cronSecret}`
          },
          body: JSON.stringify({ report })
        })

        if (!saveResponse.ok) {
          console.warn(`⚠️ Save failed for ${ctx.locationName}:`, saveResponse.status)
        } else {
          console.log(`✅ Saved report for ${ctx.locationName}`)
        }
      } catch (saveError) {
        console.warn(`⚠️ Save error for ${ctx.locationName}:`, saveError)
      }

      return jsonResponse({
        success: true,
        timestamp: new Date().toISOString(),
        backend: 'bun-multi-location',
        actions: {
          surf_data_fetched: true,
          ai_report_generated: true,
          new_report_id: report.id,
          location: ctx.locationName,
          report_quality: {
            word_count: report.generation_meta.word_count,
            paragraphs: report.generation_meta.paragraphs,
            length: report.generation_meta.report_length,
          }
        }
      })

    } catch (error) {
      console.log('❌ Cron endpoint failed:', error)
      return jsonResponse({
        success: false,
        error: 'Cron generation failed',
        details: error instanceof Error ? error.message : String(error)
      }, 500)
    }
  }

  return jsonResponse({ error: 'Not found' }, 404)
}

if (import.meta.main) {
  const port = parseInt(process.env.PORT || '3000')

  console.log(`🚀 Swells (multi-location) starting on port ${port}`)
  console.log(`⚡ Runtime: Bun ${Bun.version}`)

  serve({
    port,
    async fetch(req) {
      try {
        return await handleRequest(req)
      } catch (error) {
        console.error('🚨 Request failed:', error)
        return jsonResponse({
          error: 'Internal error',
          details: error instanceof Error ? error.message : String(error)
        }, 500)
      }
    }
  })

  console.log(`✅ Bun server running at http://localhost:${port}`)
}
