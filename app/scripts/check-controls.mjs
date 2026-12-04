#!/usr/bin/env node
/**
 * Retime invariant check for the parametric controls.
 *
 * Every control that moves time (global Duration, per-layer Speed / Delay /
 * Draw-on) rewrites keyframe times. Lottie requires those times to be strictly
 * increasing, and players don't fail gracefully when they aren't: the property
 * stops advancing and its layer reads as frozen — or vanishes — for the WHOLE
 * clip. That has bitten twice, both times only at certain scale factors, which
 * is exactly the kind of bug a human tester finds by accident.
 *
 * So: sweep every real scene in the workbench through its whole Duration range
 * and every time control's extremes, and assert no track ever goes backwards.
 *
 *   node scripts/check-controls.mjs
 *
 * Exits non-zero on any invalid track. Bundles the real derivation code with
 * rolldown (Vite 8's own bundler, already installed) so this exercises shipping
 * behaviour rather than a reimplementation of it.
 */
import { rolldown } from 'rolldown'
import { readFileSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const APP = dirname(dirname(fileURLToPath(import.meta.url)))
const PROJECTS = join(APP, '..', 'workbench', 'public', 'projects')
const BUNDLE = join(APP, 'node_modules', '.cache', 'check-controls.cjs')

/** Sweep the full range when it's small, otherwise ~1500 evenly spread values —
 *  collisions depend on where a scale factor's fractional part lands, so
 *  coverage has to be spread across the range, never just its ends. */
function sweep(min, max, cap = 1500) {
  const span = max - min
  if (span <= cap) return Array.from({ length: span + 1 }, (_, i) => min + i)
  const step = span / cap
  return Array.from({ length: cap + 1 }, (_, i) => Math.round(min + i * step))
}

/** Every animated keyframe track in a document, as (keys, layerName).
 *  One walker behind all three assertions below — they each carried a copy. */
function forEachTrack(doc, visit) {
  const scan = (value, nm, depth = 0) => {
    if (depth > 14 || !value || typeof value !== 'object') return
    if (Array.isArray(value)) { for (const v of value) scan(v, nm, depth + 1); return }
    if (value.a === 1 && Array.isArray(value.k) && typeof value.k[0]?.t === 'number') { visit(value.k, nm); return }
    for (const v of Object.values(value)) scan(v, nm, depth + 1)
  }
  const layers = (list) => { for (const l of list ?? []) { scan(l.ks, l.nm); scan(l.shapes, l.nm) } }
  layers(doc.layers)
  for (const a of doc.assets ?? []) if (a.layers) layers(a.layers)
}

/** Matched (retimed, pristine) track pairs, for assertions that need to know
 *  what the scene looked like BEFORE the control touched it. */
function forEachTrackPair(out, base, visit) {
  const walk = (o, b, nm, depth = 0) => {
    if (depth > 14 || !o || !b || typeof o !== 'object' || typeof b !== 'object') return
    if (Array.isArray(o)) {
      if (Array.isArray(b)) o.forEach((x, i) => walk(x, b[i], nm, depth + 1))
      return
    }
    const ok = o.a === 1 && Array.isArray(o.k) ? o.k : null
    const bk = b.a === 1 && Array.isArray(b.k) ? b.k : null
    if (ok && bk) { visit(ok, bk, nm); return }
    for (const key of Object.keys(o)) walk(o[key], b[key], nm, depth + 1)
  }
  const layers = (ol, bl) => {
    ;(ol ?? []).forEach((l, i) => {
      const b = bl?.[i]
      if (b) { walk(l.ks, b.ks, l.nm); walk(l.shapes, b.shapes, l.nm) }
    })
  }
  layers(out.layers, base.layers)
  ;(out.assets ?? []).forEach((a, i) => { if (a.layers) layers(a.layers, base.assets?.[i]?.layers) })
}

/** Keyframes that actually play, i.e. at or before the comp's out-point.
 *
 *  A pure Duration scale is strictly monotone, so it must never DROP one of
 *  these: the merge that keeps times valid would otherwise quietly eat an
 *  instant jump (the 1-frame pair a cloud wraps on), leaving motion that is
 *  legal but no longer the motion the agent authored.
 *
 *  Keyframes PAST the out-point are excluded on purpose — a scene can carry
 *  them (worldwide's `dot` runs to 216 in a 210-frame comp), they never render,
 *  and the retime's clamp legitimately collapses them onto the final frame. */
function countKeys(doc, limit) {
  let n = 0
  forEachTrack(doc, (keys) => {
    for (const k of keys) if (k.t <= limit + 1e-6) n++
  })
  return n
}

/** Layers holding a keyframe track whose times don't strictly increase.
 *  Invalid Lottie: the property stops advancing and its layer reads as frozen,
 *  or vanishes, for the whole clip. */
function invalidTracks(doc) {
  const bad = new Set()
  forEachTrack(doc, (keys, nm) => {
    for (let i = 1; i < keys.length; i++) {
      if (keys[i].t <= keys[i - 1].t) { bad.add(nm); return }
    }
  })
  return [...bad]
}

/** Layers where a retime left an authored CUT that the player can land inside.
 *
 *  The frame sampler only reads whole frames. A cut authored as a 1-frame ramp
 *  is safe at the authored rate — the samples fall on its endpoints — but a
 *  retime moves it onto fractions of a frame, and an integer sample landing
 *  between the endpoints renders one frame of a cloud stranded mid-screen.
 *  A held keyframe (`h:1`) makes the jump exact, so no sample can fall in.
 *
 *  Discriminated against the BASE, not the output: a cut is something the
 *  agent authored within a frame. A 3-frame blink squeezed below a frame by an
 *  extreme compression is not a cut — it is a fast animation being played
 *  fast — and holding it would be wrong. Only flags when an integer actually
 *  falls in the open interval, which is why the same scene can be clean at
 *  240f and broken at 260f. */
function unheldCuts(out, base) {
  const bad = new Set()
  forEachTrackPair(out, base, (ok, bk, nm) => {
    if (ok.length !== bk.length || typeof bk[0]?.s?.[0] !== 'number') return
    // Cheap gate first: most tracks contain no sub-frame step at all, and the
    // value range below is only worth computing for one that does.
    let anyStep = false
    for (let i = 1; i < bk.length; i++) if (bk[i].t - bk[i - 1].t <= 1) { anyStep = true; break }
    if (!anyStep) return
    const dims = bk[0].s.length
    const lo = new Array(dims).fill(Infinity)
    const hi = new Array(dims).fill(-Infinity)
    for (const k of bk) {
      for (let j = 0; j < dims; j++) {
        const v = k.s[j] ?? 0
        if (v < lo[j]) lo[j] = v
        if (v > hi[j]) hi[j] = v
      }
    }
    let range = 0
    for (let j = 0; j < dims; j++) range = Math.max(range, hi[j] - lo[j])
    if (!(range > 0)) return
    for (let i = 1; i < bk.length; i++) {
      if (bk[i].t - bk[i - 1].t > 1) continue // authored as a real move, not a cut
      let delta = 0
      for (let j = 0; j < dims; j++) delta = Math.max(delta, Math.abs((bk[i].s[j] ?? 0) - (bk[i - 1].s[j] ?? 0)))
      if (delta <= range * 0.25) continue // not a jump worth seeing
      const a = ok[i - 1].t, c = ok[i].t
      if (Math.ceil(a) > a && Math.ceil(a) < c && !ok[i - 1].h) { bad.add(nm); return }
    }
  })
  return [...bad]
}

/**
 * THE ACCURACY LAW, mechanically. A `color` parameter must not bind a gradient
 * and a `gradient` parameter must not bind a flat colour — a swatch standing in
 * for a ramp is a silent lie about every stop but one, and prose in the skill
 * cannot stop it from shipping. Also checks that every `sid` resolves: a
 * dangling reference renders in Skottie (it falls back to the inline value) and
 * is a bet on lottie-web and ThorVG that we have no reason to take.
 */
function parameterProblems(doc, controlsJson) {
  let parsed
  try { parsed = JSON.parse(controlsJson) } catch { return [] }
  const params = Array.isArray(parsed?.parameters) ? parsed.parameters : []
  if (!params.length) return []
  const out = []

  const bound = new Map()
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (!Array.isArray(node)) {
      for (const [key, v] of Object.entries(node)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.sid === 'string') {
          const isRamp = typeof v.p === 'number' && v.k && typeof v.k === 'object' && Array.isArray(v.k.k)
          bound.set(v.sid, { key, isRamp: (bound.get(v.sid)?.isRamp ?? false) || isRamp })
        }
      }
    }
    for (const v of Array.isArray(node) ? node : Object.values(node)) walk(v)
  }
  walk(doc)

  if (params.length > 8) out.push(`${params.length} parameters — the budget is 8`)
  for (const p of params) {
    const id = p?.id ?? p?.sid ?? '(unnamed)'
    if (typeof p?.sid !== 'string' || !p.sid) { out.push(`${id}: no sid`); continue }
    if (typeof p?.label !== 'string' || !p.label.trim()) out.push(`${id}: no label`)
    const hit = bound.get(p.sid)
    if (!hit) { out.push(`${id}: sid "${p.sid}" is on no property`); continue }
    if (!doc.slots || !(p.sid in doc.slots)) {
      out.push(`${id}: sid "${p.sid}" is not published in slots — unresolved for lottie-web/ThorVG`)
    }
    if (p.kind === 'color' && hit.isRamp) out.push(`${id}: kind "color" bound to a GRADIENT ramp — accuracy law`)
    if (p.kind === 'gradient' && !hit.isRamp) out.push(`${id}: kind "gradient" bound to a flat "${hit.key}" — accuracy law`)
  }
  return out
}

const bundle = await rolldown({
  input: join(APP, 'src', 'engine', 'controls', 'deriveControls.ts'),
  platform: 'node',
  resolve: { alias: { '@': join(APP, 'src') } },
  logLevel: 'silent',
})
await bundle.write({ file: BUNDLE, format: 'cjs' })
await bundle.close()
const PARAM_BUNDLE = join(APP, 'node_modules', '.cache', 'check-params.cjs')
const paramBundle = await rolldown({
  input: join(APP, 'src', 'engine', 'lottie', 'parameters.ts'),
  platform: 'node',
  resolve: { alias: { '@': join(APP, 'src') } },
  logLevel: 'silent',
})
await paramBundle.write({ file: PARAM_BUNDLE, format: 'cjs' })
await paramBundle.close()

const { createRequire } = await import('node:module')
const { deriveControls, applyControlValues, parseLayerControlSpecs } = createRequire(import.meta.url)(BUNDLE)
const {
  parseParameterSpecs, applyParameterOverride, readParameterValue,
} = createRequire(import.meta.url)(PARAM_BUNDLE)

/**
 * A retime and a content parameter must COMPOSE. Both recompute from the
 * pristine doc, so in principle they cannot fight — but "in principle" is not a
 * test, and the way this breaks is SILENT: if `applyControlValues` rebuilt a
 * gradient property it would drop the `sid`, the override would resolve to
 * nothing, and the picture would ignore every edit while the panel kept
 * reporting the new value.
 */
function retimeParameterProblems(base, controlsJson, manifest) {
  const specs = parseParameterSpecs(controlsJson).filter((s) => s.kind === 'gradient')
  const duration = manifest.controls.find((c) => c.binding.kind === 'duration')
  if (!specs.length || !duration) return []
  const out = []
  const target = Math.round(((duration.min ?? 0) + (duration.max ?? 0)) / 2)
  const doc = applyControlValues(base, manifest, { [duration.id]: target })
  if (doc.op !== target) out.push(`retime to ${target} did not take (op=${doc.op})`)

  for (const spec of specs) {
    // Compare against the PRISTINE value, not the retimed one. Reading the
    // retimed doc twice would happily agree with itself while the retime had
    // quietly truncated the ramp.
    const pristineValue = readParameterValue(base, spec)
    const authored = readParameterValue(doc, spec)
    if (!authored) { out.push(`${spec.id}: binding lost by the retime — the override would be a no-op`); continue }
    if (pristineValue && authored.stops.length !== pristineValue.stops.length) {
      out.push(`${spec.id}: retime changed the ramp (${pristineValue.stops.length} stops → ${authored.stops.length})`)
    }
    if (pristineValue && authored.type !== pristineValue.type) {
      out.push(`${spec.id}: retime changed the gradient type (${pristineValue.type} → ${authored.type})`)
    }
    // A retime must not un-publish the slot either, or the shipped doc goes out
    // with a sid no runtime can resolve.
    if (!doc.slots || !(spec.sid in doc.slots)) {
      out.push(`${spec.id}: sid "${spec.sid}" is no longer published in slots after the retime`)
    }
    const probe = '#FF00FF'
    applyParameterOverride(doc, spec, {
      ...authored,
      stops: authored.stops.map((s, i) => (i === 0 ? { ...s, color: probe } : s)),
    }, () => {})
    const after = readParameterValue(doc, spec)
    if (after?.stops?.[0]?.color !== probe) out.push(`${spec.id}: override did not land on a retimed doc`)
    if (after?.stops?.length !== authored.stops.length) out.push(`${spec.id}: override changed the stop count`)
    if (doc.op !== target) out.push(`${spec.id}: the override undid the retime`)
  }
  return out
}

/**
 * A shape layer's `shapes` is an item list like any group's `it`: Lottie lets a
 * path, stroke or trim sit there with no wrapping group, and agents write that
 * (a hatch of vector lines straight on the layer). The derivation once assumed
 * every top-level item was a group and threw "it is not iterable" after a
 * finished generation, so the whole run read as failed. Derive and apply every
 * control on such a layer; a throw or a lost draw-on fails the check.
 */
function looseShapesProblems() {
  const ease = { o: { x: [0.33], y: [0] }, i: { x: [0.67], y: [1] } }
  const anim = (a, b) => ({ a: 1, k: [{ t: 0, s: [a], ...ease }, { t: 48, s: [b] }] })
  const path = { ty: 'sh', nm: 'line', ks: { a: 0, k: { c: false, v: [[0, 0], [100, 0]], i: [[0, 0], [0, 0]], o: [[0, 0], [0, 0]] } } }
  const stroke = { ty: 'st', c: { a: 0, k: [0, 0, 0, 1] }, o: { a: 0, k: 15 }, w: { a: 0, k: 2 }, lc: 2, lj: 2 }
  const layer = (ind, nm, shapes) => ({
    ddd: 0, ind, ty: 4, nm, sr: 1, ao: 0, ip: 0, op: 60, st: 0, bm: 0, shapes,
    ks: {
      o: { a: 0, k: 100 }, r: { a: 0, k: 0 }, a: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100, 100] },
      p: { a: 1, k: [{ t: 0, s: [50, 50, 0], ...ease }, { t: 60, s: [60, 50, 0] }] },
    },
  })
  const base = {
    v: '5.7.0', fr: 30, ip: 0, op: 60, w: 100, h: 100,
    layers: [
      // Loose items only, the trim among them.
      layer(1, 'hatch', [path, stroke, { ty: 'tm', s: { a: 0, k: 0 }, e: anim(0, 100), o: { a: 0, k: 0 }, m: 1 }]),
      // Loose items beside a group, a group with no `it`, a null inside a group.
      layer(2, 'mixed', [path, stroke, { ty: 'gr', nm: 'empty' }, { ty: 'gr', nm: 'g', it: [path, null, stroke] }]),
      // A null entry, and a shape layer with no shapes list at all.
      layer(3, 'holes', [null, path, stroke]),
      { ...layer(4, 'bare', []), shapes: undefined },
    ],
  }
  const out = []
  let manifest
  try { manifest = deriveControls(base, {}, [], true) } catch (e) { return [`deriveControls threw: ${e.message}`] }
  if (!manifest.controls.some((c) => c.binding.kind === 'trim-dur' && c.layerNm === 'hatch')) {
    out.push('no Draw-on control for a trim that sits straight on the layer')
  }
  for (const c of manifest.controls) {
    const values = c.options ? c.options.map((o) => o.value) : [c.min, c.max, c.offValue, c.value]
    for (const v of values) {
      if (v == null) continue
      try { applyControlValues(base, manifest, { [c.id]: v }) } catch (e) { out.push(`${c.id}=${v} threw: ${e.message}`) }
    }
  }
  return out
}

{
  const problems = looseShapesProblems()
  console.log(`${problems.length ? 'FAIL' : 'PASS'}  fixture: shapes straight on the layer, no group`)
  for (const p of problems) console.log(`        ${p}`)
  if (problems.length) process.exitCode = 1
}

const scenes = existsSync(PROJECTS)
  ? readdirSync(PROJECTS).filter((s) => existsSync(join(PROJECTS, s, 'scene-1', 'lottie.json')))
  : []
if (scenes.length === 0) {
  console.log('No workbench scenes to check — nothing to do.')
  process.exit(0)
}

let failures = 0
let checks = 0
for (const slug of scenes) {
  const dir = join(PROJECTS, slug, 'scene-1')
  const base = JSON.parse(readFileSync(join(dir, 'lottie.json'), 'utf8'))
  const controlsPath = join(dir, 'controls.json')
  const specs = existsSync(controlsPath) ? parseLayerControlSpecs(readFileSync(controlsPath, 'utf8')) : []
  const manifest = deriveControls(base, {}, specs, true)

  const layerCount = new Set(manifest.controls.map((c) => c.layerNm).filter(Boolean)).size
  const timeControls = manifest.controls.filter((c) =>
    ['duration', 'layer-speed', 'layer-delay', 'trim-dur', 'stagger'].includes(c.binding.kind))

  const baseKeys = countKeys(base, base.op)
  const broken = []
  if (existsSync(controlsPath)) {
    const cj = readFileSync(controlsPath, 'utf8')
    for (const problem of parameterProblems(base, cj)) broken.push(`parameters — ${problem}`)
    for (const problem of retimeParameterProblems(base, cj, manifest)) broken.push(`retime+parameter — ${problem}`)
  }
  for (const c of timeControls) {
    const isDuration = c.binding.kind === 'duration'
    const values = isDuration
      ? sweep(c.min, c.max)
      : [c.min, Math.round(((c.min ?? 0) + (c.max ?? 0)) / 2), c.max].filter((v) => v != null)
    for (const v of values) {
      checks++
      const out = applyControlValues(base, manifest, { [c.id]: v })
      const bad = invalidTracks(out)
      const stranded = unheldCuts(out, base)
      if (bad.length) broken.push(`${c.id}=${v} → backwards times on ${bad.join(', ')}`)
      else if (stranded.length) broken.push(`${c.id}=${v} → cut the sampler can land inside on ${stranded.join(', ')}`)
      // Per-layer Speed/Delay can legitimately push keyframes past the end of
      // the comp, where the clamp merges them; a global Duration scale cannot.
      else if (isDuration && countKeys(out, out.op) < baseKeys) {
        broken.push(`${c.id}=${v} → dropped ${baseKeys - countKeys(out, out.op)} playable keyframe(s)`)
      }
      // Markers (intro-loop scenes) are doc-level time anchors: a Duration
      // retime must scale them with the keyframes, or the player loops from
      // the OLD frame number and the verified seam lands mid-intro.
      else if (isDuration && Array.isArray(base.markers) && base.markers.length) {
        const f = base.op > 0 ? v / base.op : 1
        const ms = Array.isArray(out.markers) ? out.markers : []
        const desynced =
          ms.length !== base.markers.length ||
          ms.some((m, i) => {
            const want = Math.min(base.markers[i].tm * f, out.op)
            return Math.abs(m.tm - want) > 0.51 || m.tm < -1e-6 || m.tm > out.op + 1e-6
          })
        if (desynced) broken.push(`${c.id}=${v} → markers desynced from the retime`)
      }
    }
  }
  const ok = broken.length === 0
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${slug} — ${manifest.controls.length} controls, ${layerCount} layers, ${timeControls.length} time knobs`)
  for (const b of broken.slice(0, 5)) console.log(`        ${b}`)
  if (broken.length > 5) console.log(`        …and ${broken.length - 5} more`)
}

rmSync(BUNDLE, { force: true })
rmSync(PARAM_BUNDLE, { force: true })
console.log(`\n${checks} retimes checked across ${scenes.length} scene(s).`)
if (failures) {
  console.error(`${failures} scene(s) produced invalid keyframe times.`)
  process.exit(1)
}
console.log('All retimes keep keyframe times strictly increasing.')
