'use strict'

const fs = require('fs')
const path = require('path')

/**
 * The one-time upgrade of a persistor's directory to the layout the
 * installed @heisenware/storage reads.
 *
 * Storage 1.x named a record's file after the MD5 of its key, without an
 * extension; later majors name it `<key>.json` and list `.json` files only.
 * A directory written by 1.x is therefore invisible to a build on a later
 * storage: the persistor would restore nothing, and every persisted
 * instance would be forgotten in silence. The storage package ships the
 * walk (`Storage.migrateFromV1`); this runs it before the persistor opens
 * the directory, and adds what the walk lacks:
 *
 * - When a key is held by a v1 file and a newer-layout file, the newer
 *   file wins. The bare walk would overwrite today's `<key>.json` with the
 *   old record. The older file is set aside as `<file>.superseded` (a name
 *   neither layout reads), never deleted.
 * - A file without extension the walk left behind is no record this build
 *   can read: it is named in a warning, never ignored.
 *
 * Idempotent: a directory in the newer layout passes untouched. A storage
 * 1.x reads its own layout and ships no walk: nothing to do then either.
 *
 * @private
 * @param {object} options
 * @param {Function} options.Storage the installed @heisenware/storage
 * @param {string} options.dir the persistor's directory
 * @param {object} options.log logger with info and warn
 */
async function upgradeStorage ({ Storage, dir, log }) {
  if (typeof Storage.migrateFromV1 !== 'function') return
  if (!fs.existsSync(dir)) return

  const { v1, current } = await records(dir)
  if (v1.length === 0) return
  log.info(
    `[VrpcPersistor] Upgrading ${v1.length} record(s) in ${dir} from the storage 1.x layout`
  )

  for (const record of v1) {
    const rival = record.key !== null && current.get(record.key)
    if (!rival) continue
    const older = rival.mtimeMs >= record.mtimeMs ? record : rival
    await fs.promises.rename(older.file, `${older.file}.superseded`)
    log.warn(
      `[VrpcPersistor] Key ${record.key} is held by a 1.x and a newer file in ${dir}: keeping the newer, ${path.basename(older.file)} set aside as superseded`
    )
  }

  await Storage.migrateFromV1(dir)

  for (const record of (await records(dir)).v1) {
    log.warn(
      `[VrpcPersistor] ${record.file} is no record this build can read and was not upgraded: the instance it may hold is not restored`
    )
  }
}

// the record files under dir: 1.x ones (no extension), and the newer ones
// (.json) by key; a 1.x file that is no record carries key null
async function records (dir) {
  const v1 = []
  const current = new Map()
  const walk = async at => {
    for (const entry of await fs.promises.readdir(at, { withFileTypes: true })) {
      const file = path.join(at, entry.name)
      if (entry.isDirectory()) {
        // never the git or lock infrastructure
        if (!entry.name.startsWith('.')) await walk(file)
      } else if (!entry.name.includes('.')) {
        const { mtimeMs } = await fs.promises.stat(file)
        v1.push({ file, key: await keyOf(file), mtimeMs })
      } else if (entry.name.endsWith('.json')) {
        const key = await keyOf(file)
        if (key === null) continue
        const { mtimeMs } = await fs.promises.stat(file)
        current.set(key, { file, key, mtimeMs })
      }
    }
  }
  await walk(dir)
  return { v1, current }
}

// the key of a { key, value } record file, null for anything else
async function keyOf (file) {
  try {
    const json = JSON.parse(await fs.promises.readFile(file, 'utf-8'))
    return json && json.key !== undefined && 'value' in json ? json.key : null
  } catch (err) {
    return null
  }
}

module.exports = upgradeStorage
