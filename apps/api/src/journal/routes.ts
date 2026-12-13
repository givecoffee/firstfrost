/**
 * Planting journals: MongoDB (ADR-011).
 *
 * A journal is one document per planting with its entries embedded. Reading a planting's
 * history is one findOne with no lookups; adding, editing or removing an entry is one
 * atomic update on that document. Every filter includes ownerId, so another account's
 * journal answers 404. Filters are built from validated values only, never from raw
 * request objects, so operator injection ({"$ne": null}) has nowhere to go.
 */
import {
  EntryInput,
  EntryNotePatch,
  LIMITS,
  type Journal,
  type JournalEntry,
  type JournalSummary,
} from '@firstfrost/core'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { MongoServerError } from 'mongodb'
import { ownerId as owner, requireAuth } from '../auth/middleware.ts'
import { isUuid, parseBody } from '../http/body.ts'
import { fail } from '../http/errors.ts'
import type { AppEnv, Deps } from '../http/types.ts'
import type { EntryDoc, JournalDoc } from './mongo.ts'
import { uuidv7 } from './uuidv7.ts'

const NOT_FOUND = 'Journal not found.'

const toEntry = ({ at, ...rest }: EntryDoc): JournalEntry =>
  ({ ...rest, at: at.toISOString() }) as JournalEntry

function toSummary(d: Omit<JournalDoc, 'entries'>): JournalSummary {
  return {
    id: d._id,
    gardenId: d.gardenId,
    garden: d.garden,
    crop: d.crop,
    label: d.label,
    entryCount: d.entryCount,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  }
}

const toJournal = (d: JournalDoc): Journal => ({ ...toSummary(d), entries: d.entries.map(toEntry) })

export function journalRoutes({ db, mongo }: Deps) {
  const { journals } = mongo
  const app = new Hono<AppEnv>()
  // Mounted at the API root (before the garden routes), so the middleware names its paths.
  const limit = bodyLimit({
    maxSize: 16 * 1024,
    onError: (c) => fail(c, 413, 'Request too large.'),
  })
  for (const path of ['/journals', '/plantings/:id/journal', '/plantings/:id/journal/*'])
    app.use(path, requireAuth, limit)

  /** Your journals, most recently written first, without their entries. */
  app.get('/journals', async (c) => {
    const ownerId = owner(c)
    const docs = await journals
      .find({ ownerId }, { projection: { entries: 0 } })
      .sort({ updatedAt: -1 })
      .limit(200)
      .toArray()
    if (docs.length === 0) return c.json({ journals: [] })
    // A garden change that commits in Postgres while MongoDB is down leaves the journal
    // side undone (gardens/routes.ts). Check the list against Postgres, the source of truth,
    // by primary key: drop journals whose planting is gone and bring copied names up to
    // date. Repairs don't touch updatedAt, so they don't reorder the list.
    const live = await db
      .selectFrom('plantings as p')
      .innerJoin('gardens as g', 'g.id', 'p.garden_id')
      .select(['p.id', 'p.label', 'g.name as garden_name'])
      .where('g.owner_id', '=', ownerId)
      .where(
        'p.id',
        'in',
        docs.map((d) => d._id),
      )
      .execute()
    const byId = new Map(live.map((r) => [r.id, r]))
    const orphans = docs.filter((d) => !byId.has(d._id)).map((d) => d._id)
    if (orphans.length > 0) await journals.deleteMany({ _id: { $in: orphans }, ownerId })
    const kept = []
    for (const d of docs) {
      const row = byId.get(d._id)
      if (!row) continue
      if (row.garden_name !== d.garden.name || row.label !== d.label) {
        await journals.updateOne(
          { _id: d._id, ownerId },
          { $set: { 'garden.name': row.garden_name, label: row.label } },
        )
        d.garden = { name: row.garden_name }
        d.label = row.label
      }
      kept.push(d)
    }
    return c.json({ journals: kept.map(toSummary) })
  })

  /** Start a planting's journal. The planting must exist in Postgres and be yours. */
  app.post('/plantings/:id/journal', async (c) => {
    const id = c.req.param('id')
    if (!isUuid(id)) return fail(c, 404, 'Planting not found.')
    const ownerId = owner(c)
    const p = await db
      .selectFrom('plantings as p')
      .innerJoin('gardens as g', 'g.id', 'p.garden_id')
      .innerJoin('crops as cr', 'cr.id', 'p.crop_id')
      .select([
        'p.id',
        'p.label',
        'g.id as garden_id',
        'g.name as garden_name',
        'cr.name as crop_name',
        'cr.frost_tolerance',
      ])
      .where('p.id', '=', id)
      .where('g.owner_id', '=', ownerId)
      .executeTakeFirst()
    if (!p) return fail(c, 404, 'Planting not found.')
    const now = new Date()
    const doc: JournalDoc = {
      _id: p.id, // the same UUIDv7 in both stores, so no mapping table is needed
      ownerId,
      gardenId: p.garden_id,
      garden: { name: p.garden_name },
      crop: { name: p.crop_name, frostTolerance: p.frost_tolerance },
      label: p.label,
      entries: [],
      entryCount: 0,
      createdAt: now,
      updatedAt: now,
    }
    try {
      await journals.insertOne(doc)
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000)
        return fail(c, 409, 'This planting already has a journal.')
      throw err
    }
    c.header('Location', `/api/plantings/${id}/journal`)
    return c.json({ journal: toJournal(doc) }, 201)
  })

  /** The whole history in one query: no joins, no second collection. */
  app.get('/plantings/:id/journal', async (c) => {
    const id = c.req.param('id')
    if (!isUuid(id)) return fail(c, 404, NOT_FOUND)
    const doc = await journals.findOne({ _id: id, ownerId: owner(c) })
    return doc ? c.json({ journal: toJournal(doc) }) : fail(c, 404, NOT_FOUND)
  })

  app.delete('/plantings/:id/journal', async (c) => {
    const id = c.req.param('id')
    if (!isUuid(id)) return fail(c, 404, NOT_FOUND)
    const r = await journals.deleteOne({ _id: id, ownerId: owner(c) })
    return r.deletedCount === 1 ? c.body(null, 204) : fail(c, 404, NOT_FOUND)
  })

  /** Atomic append: $push and the counter move together, and a full journal is refused. */
  app.post('/plantings/:id/journal/entries', async (c) => {
    const id = c.req.param('id')
    if (!isUuid(id)) return fail(c, 404, NOT_FOUND)
    const body = await parseBody(c, EntryInput)
    if (!body.ok) return body.res
    const ownerId = owner(c)
    const now = new Date()
    const entry = { ...body.data, id: uuidv7(now.getTime()), at: now } as EntryDoc
    const r = await journals.updateOne(
      { _id: id, ownerId, entryCount: { $lt: LIMITS.journalEntries } },
      { $push: { entries: entry }, $inc: { entryCount: 1 }, $set: { updatedAt: now } },
    )
    if (r.matchedCount === 0) {
      const exists = await journals.countDocuments({ _id: id, ownerId }, { limit: 1 })
      return exists
        ? fail(c, 409, `A journal holds at most ${LIMITS.journalEntries} entries.`)
        : fail(c, 404, NOT_FOUND)
    }
    return c.json({ entry: toEntry(entry) }, 201)
  })

  /** Edit one embedded entry in place, by its id (the positional $ operator). */
  app.patch('/plantings/:id/journal/entries/:entryId', async (c) => {
    const { id, entryId } = c.req.param()
    if (!isUuid(id) || !isUuid(entryId)) return fail(c, 404, 'Entry not found.')
    const body = await parseBody(c, EntryNotePatch)
    if (!body.ok) return body.res
    const { note } = body.data
    const ownerId = owner(c)
    // An observation is only its note, so it can't be emptied. The rule sits in the
    // filter, so checking it and writing are one atomic step.
    const match = note === '' ? { id: entryId, kind: { $ne: 'observe' as const } } : { id: entryId }
    const doc = await journals.findOneAndUpdate(
      { _id: id, ownerId, entries: { $elemMatch: match } },
      { $set: { 'entries.$.note': note, updatedAt: new Date() } },
      { returnDocument: 'after', projection: { entries: { $elemMatch: { id: entryId } } } },
    )
    const entry = doc?.entries[0]
    if (entry) return c.json({ entry: toEntry(entry) })
    const exists = await journals.countDocuments(
      { _id: id, ownerId, 'entries.id': entryId },
      { limit: 1 },
    )
    return exists
      ? fail(c, 400, 'Check the highlighted fields.', { note: 'Say what you saw.' })
      : fail(c, 404, 'Entry not found.')
  })

  app.delete('/plantings/:id/journal/entries/:entryId', async (c) => {
    const { id, entryId } = c.req.param()
    if (!isUuid(id) || !isUuid(entryId)) return fail(c, 404, 'Entry not found.')
    const r = await journals.updateOne(
      { _id: id, ownerId: owner(c), 'entries.id': entryId },
      {
        $pull: { entries: { id: entryId } },
        $inc: { entryCount: -1 },
        $set: { updatedAt: new Date() },
      },
    )
    return r.matchedCount === 1 ? c.body(null, 204) : fail(c, 404, 'Entry not found.')
  })

  return app
}
