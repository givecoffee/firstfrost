/**
 * Gardens and plantings: Postgres, through Kysely (ADR-011).
 *
 * Every query is parameterized (Kysely binds every value), and every query is scoped to
 * the signed-in owner. Another account's garden answers 404, not 403, so ids can't be
 * probed for existence.
 */
import {
  GardenInput,
  GardenPatch,
  PlantingInput,
  PlantingPatch,
  type Garden,
  type GardenSummary,
  type Planting,
} from '@firstfrost/core'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { sql, type Kysely } from 'kysely'
import { ownerId as owner, requireAuth } from '../auth/middleware.ts'
import { isForeignKeyViolation, isUniqueViolation, type DB } from '../db/index.ts'
import type { Database } from '../db/types.ts'
import { isUuid, parseBody } from '../http/body.ts'
import { fail } from '../http/errors.ts'
import type { AppEnv, Deps } from '../http/types.ts'
import { isMongoUnavailable } from '../journal/mongo.ts'

const DUPLICATE_NAME = 'You already have a garden with that name.'
const UNKNOWN_CROP = 'Pick a crop from the list.'

/** One planting with its crop, joined. The shape every planting endpoint returns. */
function plantingQuery(db: Kysely<Database>) {
  return db
    .selectFrom('plantings as p')
    .innerJoin('crops as c', 'c.id', 'p.crop_id')
    .innerJoin('gardens as g', 'g.id', 'p.garden_id')
    .select([
      'p.id',
      'p.garden_id',
      'p.label',
      'p.planted_on',
      'p.status',
      'p.notes',
      'p.created_at',
      'p.updated_at',
      'c.id as crop_id',
      'c.name as crop_name',
      'c.frost_tolerance',
      sql<number>`c.min_temp_c::float8`.as('min_temp_c'),
    ])
}

type PlantingRow = Awaited<ReturnType<ReturnType<typeof plantingQuery>['executeTakeFirstOrThrow']>>

export const toPlanting = (r: PlantingRow): Planting => ({
  id: r.id,
  gardenId: r.garden_id,
  label: r.label,
  plantedOn: r.planted_on,
  status: r.status,
  notes: r.notes,
  crop: {
    id: r.crop_id,
    name: r.crop_name,
    frostTolerance: r.frost_tolerance,
    minTempC: r.min_temp_c,
  },
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
})

export function gardenRoutes({ db, mongo, logger }: Deps) {
  /**
   * Postgres is the source of truth, and by the time this runs its change has committed.
   * MongoDB only holds the journals and their copied names, and Postgres can't reach into
   * it, so the journal side is a follow-up step. If MongoDB is unreachable, the change still
   * happened: answer with it, not with an error, and log what was left undone. The owner's
   * next journal list repairs it (journal/routes.ts). Any other MongoDB error is a bug and
   * still fails the request.
   */
  async function followUp(
    c: Context<AppEnv>,
    left: string,
    ids: Record<string, string>,
    step: () => Promise<unknown>,
  ) {
    try {
      await step()
    } catch (err) {
      if (!isMongoUnavailable(err, () => mongo.db.client)) throw err
      logger.warn(
        { requestId: c.get('requestId'), ...ids, err: (err as Error).message },
        `mongo unavailable: ${left}`,
      )
    }
  }

  const app = new Hono<AppEnv>()
  // Mounted at the API root, so the middleware names its own paths. With '*' it would
  // also run for every other /api path, and an unknown path would answer 401, not 404.
  const limit = bodyLimit({
    maxSize: 64 * 1024,
    onError: (c) => fail(c, 413, 'Request too large.'),
  })
  for (const path of ['/crops', '/gardens', '/gardens/*', '/plantings/*'])
    app.use(path, requireAuth, limit)

  // ---- crops (reference data, read-only to the API) --------------------------

  app.get('/crops', async (c) => {
    const rows = await db
      .selectFrom('crops')
      .select(['id', 'name', 'frost_tolerance', sql<number>`min_temp_c::float8`.as('min_temp_c')])
      .orderBy('name')
      .execute()
    c.header('Cache-Control', 'private, max-age=300')
    return c.json({
      crops: rows.map((r) => ({
        id: r.id,
        name: r.name,
        frostTolerance: r.frost_tolerance,
        minTempC: r.min_temp_c,
      })),
    })
  })

  // ---- gardens ---------------------------------------------------------------

  app.get('/gardens', async (c) => {
    const rows = await db
      .selectFrom('gardens as g')
      .leftJoin('plantings as p', 'p.garden_id', 'g.id')
      .select(['g.id', 'g.name', 'g.kind', 'g.created_at', 'g.updated_at'])
      .select((eb) => eb.fn.count<string>('p.id').as('planting_count'))
      .where('g.owner_id', '=', owner(c))
      .groupBy('g.id')
      .orderBy('g.created_at', 'desc')
      .execute()
    const gardens: GardenSummary[] = rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      plantingCount: Number(r.planting_count),
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    }))
    return c.json({ gardens })
  })

  /** A garden and its plantings with their crops: one round trip, two joins. */
  async function loadGarden(id: string, ownerId: string): Promise<Garden | undefined> {
    const g = await db
      .selectFrom('gardens')
      .select([
        'id',
        'name',
        'kind',
        'created_at',
        'updated_at',
        sql<number | null>`lat::float8`.as('lat'),
        sql<number | null>`lon::float8`.as('lon'),
      ])
      .where('id', '=', id)
      .where('owner_id', '=', ownerId)
      .executeTakeFirst()
    if (!g) return undefined
    const plantings = await plantingQuery(db)
      .where('p.garden_id', '=', id)
      .orderBy('p.planted_on')
      .orderBy('p.id')
      .execute()
    return {
      id: g.id,
      name: g.name,
      kind: g.kind,
      location: g.lat === null || g.lon === null ? null : { lat: g.lat, lon: g.lon },
      createdAt: g.created_at.toISOString(),
      updatedAt: g.updated_at.toISOString(),
      plantings: plantings.map(toPlanting),
    }
  }

  app.get('/gardens/:id', async (c) => {
    const id = c.req.param('id')
    if (!isUuid(id)) return fail(c, 404, 'Garden not found.')
    const garden = await loadGarden(id, owner(c))
    return garden ? c.json({ garden }) : fail(c, 404, 'Garden not found.')
  })

  app.post('/gardens', async (c) => {
    const body = await parseBody(c, GardenInput)
    if (!body.ok) return body.res
    const { name, kind, location, plantings } = body.data
    const ownerId = owner(c)
    try {
      // The garden and its first plantings commit together or not at all: one bad crop id
      // rolls back the garden too, so the client never sees half a garden.
      const id = await db.transaction().execute(async (trx) => {
        const g = await trx
          .insertInto('gardens')
          .values({
            owner_id: ownerId,
            name,
            kind,
            lat: location?.lat ?? null,
            lon: location?.lon ?? null,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        if (plantings.length > 0) {
          await trx
            .insertInto('plantings')
            .values(
              plantings.map((p) => ({
                garden_id: g.id,
                crop_id: p.cropId,
                label: p.label,
                planted_on: p.plantedOn,
                status: p.status,
                notes: p.notes,
              })),
            )
            .execute()
        }
        return g.id
      })
      const garden = await loadGarden(id, ownerId)
      c.header('Location', `/api/gardens/${id}`)
      return c.json({ garden }, 201)
    } catch (err) {
      if (isUniqueViolation(err)) return fail(c, 409, DUPLICATE_NAME, { name: DUPLICATE_NAME })
      if (isForeignKeyViolation(err)) return fail(c, 400, UNKNOWN_CROP, { plantings: UNKNOWN_CROP })
      throw err
    }
  })

  app.patch('/gardens/:id', async (c) => {
    const id = c.req.param('id')
    if (!isUuid(id)) return fail(c, 404, 'Garden not found.')
    const body = await parseBody(c, GardenPatch)
    if (!body.ok) return body.res
    const ownerId = owner(c)
    const { name, kind, location } = body.data
    try {
      const updated = await db
        .updateTable('gardens')
        .set({
          ...(name !== undefined && { name }),
          ...(kind !== undefined && { kind }),
          // null clears the location; leaving it out leaves it as it was.
          ...(location !== undefined && { lat: location?.lat ?? null, lon: location?.lon ?? null }),
        })
        .where('id', '=', id)
        .where('owner_id', '=', ownerId)
        .returning(['id', 'name'])
        .executeTakeFirst()
      if (!updated) return fail(c, 404, 'Garden not found.')
      // The journals carry a copy of the garden's name. Keep the copies current; this is
      // the price of reading a journal without a join (ADR-011).
      if (body.data.name !== undefined) {
        await followUp(c, 'journals keep the old garden name', { gardenId: id }, () =>
          mongo.journals.updateMany(
            { gardenId: id, ownerId },
            { $set: { 'garden.name': updated.name } },
          ),
        )
      }
      return c.json({ garden: await loadGarden(id, ownerId) })
    } catch (err) {
      if (isUniqueViolation(err)) return fail(c, 409, DUPLICATE_NAME, { name: DUPLICATE_NAME })
      throw err
    }
  })

  app.delete('/gardens/:id', async (c) => {
    const id = c.req.param('id')
    if (!isUuid(id)) return fail(c, 404, 'Garden not found.')
    const ownerId = owner(c)
    // ON DELETE CASCADE removes the plantings in the same statement.
    const deleted = await db
      .deleteFrom('gardens')
      .where('id', '=', id)
      .where('owner_id', '=', ownerId)
      .returning('id')
      .executeTakeFirst()
    if (!deleted) return fail(c, 404, 'Garden not found.')
    // Postgres can't cascade into MongoDB, so the journals go after the commit. If MongoDB
    // is down they stay behind, and the owner's next journal list removes them.
    await followUp(c, "the garden's journals were left behind", { gardenId: id }, () =>
      mongo.journals.deleteMany({ gardenId: id, ownerId }),
    )
    return c.body(null, 204)
  })

  // ---- plantings -------------------------------------------------------------

  app.post('/gardens/:id/plantings', async (c) => {
    const gardenId = c.req.param('id')
    if (!isUuid(gardenId)) return fail(c, 404, 'Garden not found.')
    const body = await parseBody(c, PlantingInput)
    if (!body.ok) return body.res
    const ownerId = owner(c)
    const p = body.data
    try {
      // INSERT ... SELECT: the row is only written if the garden exists and is yours,
      // in one statement, with no gap between the check and the insert.
      const inserted = await db
        .insertInto('plantings')
        .columns(['garden_id', 'crop_id', 'label', 'planted_on', 'status', 'notes'])
        .expression((eb) =>
          eb
            .selectFrom('gardens')
            .select([
              'id',
              eb.val(p.cropId).as('crop_id'),
              eb.val(p.label).as('label'),
              sql<string>`${p.plantedOn}::date`.as('planted_on'),
              eb.val(p.status).as('status'),
              eb.val(p.notes).as('notes'),
            ])
            .where('id', '=', gardenId)
            .where('owner_id', '=', ownerId),
        )
        .returning('id')
        .executeTakeFirst()
      if (!inserted) return fail(c, 404, 'Garden not found.')
      const planting = await plantingQuery(db)
        .where('p.id', '=', inserted.id)
        .executeTakeFirstOrThrow()
      c.header('Location', `/api/plantings/${inserted.id}`)
      return c.json({ planting: toPlanting(planting) }, 201)
    } catch (err) {
      // The foreign key, not the API, is what rejects a crop that doesn't exist.
      if (isForeignKeyViolation(err)) return fail(c, 400, UNKNOWN_CROP, { cropId: UNKNOWN_CROP })
      throw err
    }
  })

  app.get('/plantings/:id', async (c) => {
    const id = c.req.param('id')
    if (!isUuid(id)) return fail(c, 404, 'Planting not found.')
    const row = await plantingQuery(db)
      .where('p.id', '=', id)
      .where('g.owner_id', '=', owner(c))
      .executeTakeFirst()
    return row ? c.json({ planting: toPlanting(row) }) : fail(c, 404, 'Planting not found.')
  })

  app.patch('/plantings/:id', async (c) => {
    const id = c.req.param('id')
    if (!isUuid(id)) return fail(c, 404, 'Planting not found.')
    const body = await parseBody(c, PlantingPatch)
    if (!body.ok) return body.res
    const { label, plantedOn, status, notes } = body.data
    const ownerId = owner(c)
    const updated = await db
      .updateTable('plantings')
      .set({
        ...(label !== undefined && { label }),
        ...(plantedOn !== undefined && { planted_on: plantedOn }),
        ...(status !== undefined && { status }),
        ...(notes !== undefined && { notes }),
      })
      .where('id', '=', id)
      .where('garden_id', 'in', (eb) =>
        eb.selectFrom('gardens').select('id').where('owner_id', '=', ownerId),
      )
      .returning('id')
      .executeTakeFirst()
    if (!updated) return fail(c, 404, 'Planting not found.')
    if (label !== undefined) {
      await followUp(c, 'the journal keeps the old label', { plantingId: id }, () =>
        mongo.journals.updateOne({ _id: id, ownerId }, { $set: { label } }),
      )
    }
    const row = await plantingQuery(db).where('p.id', '=', id).executeTakeFirstOrThrow()
    return c.json({ planting: toPlanting(row) })
  })

  app.delete('/plantings/:id', async (c) => {
    const id = c.req.param('id')
    if (!isUuid(id)) return fail(c, 404, 'Planting not found.')
    const ownerId = owner(c)
    const deleted = await db
      .deleteFrom('plantings')
      .where('id', '=', id)
      .where('garden_id', 'in', (eb) =>
        eb.selectFrom('gardens').select('id').where('owner_id', '=', ownerId),
      )
      .returning('id')
      .executeTakeFirst()
    if (!deleted) return fail(c, 404, 'Planting not found.')
    await followUp(c, "the planting's journal was left behind", { plantingId: id }, () =>
      mongo.journals.deleteOne({ _id: id, ownerId }),
    )
    return c.body(null, 204)
  })

  return app
}

export type { DB }
