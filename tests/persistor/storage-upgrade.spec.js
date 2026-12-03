'use strict'

/* global describe, it, afterEach */
const { expect } = require('chai')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const Storage = require('@heisenware/storage')
const { VrpcAdapter, VrpcPersistor } = require('../../index')

// A persistor keeps its instances through @heisenware/storage, whose file
// layout changed after 1.x: 1.x names a record's file after the MD5 of its
// key, without an extension; later majors name it <key>.json and list
// .json files only. A directory 1.x wrote is upgraded before the persistor
// opens it, or a service or a native agent that moves its storage forward
// forgets every persisted instance in silence.

const HOUR = 60 * 60 * 1000

const quiet = () => {
  const lines = { info: [], warn: [], error: [] }
  return {
    lines,
    debug: () => {},
    info: m => lines.info.push(m),
    warn: m => lines.warn.push(m),
    error: m => lines.error.push(m)
  }
}

// a record the way storage 1.x wrote it: MD5 file name, { key, value }
const writeV1 = (dir, folder, key, value, { age = 0 } = {}) => {
  const file = path.join(dir, folder, crypto.createHash('md5').update(key).digest('hex'))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ key, value }))
  const then = new Date(Date.now() - age)
  fs.utimesSync(file, then, then)
  return file
}

// a record the way later storage writes it: <key>.json, the same body
const writeCurrent = (dir, folder, key, value, { age = 0 } = {}) => {
  const file = path.join(dir, folder, `${key}.json`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ key, value }, null, 2))
  const then = new Date(Date.now() - age)
  fs.utimesSync(file, then, then)
  return file
}

describe('a persistor directory storage 1.x wrote', () => {
  const dirs = []

  const newDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrpc-storage-upgrade-'))
    dirs.push(dir)
    return dir
  }

  // restores through a real persistor, recording what it creates
  const restore = async (dir, log) => {
    const created = []
    const agentInstance = {
      _agent: 'test-agent',
      create: ({ className, args, instance }) => created.push({ className, args, instance })
    }
    const persistor = new VrpcPersistor({ log, agentInstance, dir })
    await persistor.restore()
    await Storage.dispose(dir)
    return created
  }

  afterEach(() => {
    VrpcAdapter.removeAllListeners('create')
    VrpcAdapter.removeAllListeners('delete')
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  const database = {
    className: 'Database',
    args: [{ dialect: 'postgres', host: 'db.example.org' }]
  }

  it('is upgraded when the persistor opens it, and every record restores', async () => {
    const dir = newDir()
    writeV1(dir, 'Database', 'mainDb', database)
    writeV1(dir, 'Label', 'assetLabel', { className: 'Label', args: [{ width: 50 }] })

    const log = quiet()
    const created = await restore(dir, log)
    expect(created.map(c => c.instance).sort()).to.deep.equal(['assetLabel', 'mainDb'])
    expect(created.find(c => c.instance === 'mainDb').args).to.deep.equal(database.args)
    // the 1.x files are gone, the records live on as <key>.json
    expect(fs.readdirSync(path.join(dir, 'Database'))).to.deep.equal(['mainDb.json'])
    expect(log.lines.info.some(m => /Upgrading 2 record\(s\)/.test(m))).to.equal(true)
    expect(log.lines.warn).to.deep.equal([])
  })

  it('passes untouched and silent when it needs no upgrade', async () => {
    const dir = newDir()
    writeCurrent(dir, 'Database', 'mainDb', database)
    const log = quiet()
    expect((await restore(dir, log)).map(c => c.instance)).to.deep.equal(['mainDb'])
    expect((await restore(dir, log)).map(c => c.instance)).to.deep.equal(['mainDb'])
    expect(fs.readdirSync(path.join(dir, 'Database'))).to.deep.equal(['mainDb.json'])
    expect(log.lines.warn).to.deep.equal([])
    expect(log.lines.info.some(m => /Upgrading/.test(m))).to.equal(false)
  })

  it('keeps the newer file of a key held in both layouts, and sets the older aside', async () => {
    const dir = newDir()
    // re-created on the new build after the upgrade: the newer layout wins
    const staleV1 = writeV1(dir, 'Label', 'assetLabel', { className: 'Label', args: [{ width: 50 }] }, { age: 48 * HOUR })
    writeCurrent(dir, 'Label', 'assetLabel', { className: 'Label', args: [{ width: 70 }] })
    // edited on the old build after a downgrade: the 1.x file wins
    const staleCurrent = writeCurrent(dir, 'Database', 'mainDb', { className: 'Database', args: [{ host: 'old' }] }, { age: 48 * HOUR })
    writeV1(dir, 'Database', 'mainDb', { className: 'Database', args: [{ host: 'new' }] })

    const log = quiet()
    const created = await restore(dir, log)
    expect(created.find(c => c.instance === 'assetLabel').args).to.deep.equal([{ width: 70 }])
    expect(created.find(c => c.instance === 'mainDb').args).to.deep.equal([{ host: 'new' }])
    // the older file is set aside, never deleted, and named in the log
    expect(fs.existsSync(staleV1)).to.equal(false)
    expect(fs.existsSync(`${staleV1}.superseded`)).to.equal(true)
    expect(JSON.parse(fs.readFileSync(staleCurrent, 'utf8')).value.args).to.deep.equal([{ host: 'new' }])
    expect(JSON.parse(fs.readFileSync(`${staleCurrent}.superseded`, 'utf8')).value.args).to.deep.equal([{ host: 'old' }])
    expect(log.lines.warn.filter(m => m.includes('superseded'))).to.have.length(2)
    // the next start finds nothing to do
    await restore(dir, log)
    expect(fs.readdirSync(path.join(dir, 'Label')).sort()).to.deep.equal(
      ['assetLabel.json', `${path.basename(staleV1)}.superseded`]
    )
    expect(log.lines.warn.filter(m => m.includes('superseded'))).to.have.length(2)
  })

  it('warns of a file it cannot read, never ignores it in silence', async () => {
    const dir = newDir()
    const broken = path.join(dir, 'Database', 'deadbeef')
    fs.mkdirSync(path.dirname(broken), { recursive: true })
    fs.writeFileSync(broken, '{"key":"mainDb","value":')
    const log = quiet()
    expect(await restore(dir, log)).to.deep.equal([])
    expect(log.lines.warn).to.have.length(1)
    expect(log.lines.warn[0]).to.match(/deadbeef/)
    expect(log.lines.warn[0]).to.match(/no record this build can read/)
  })

  it('needs nothing done when it does not exist yet', async () => {
    const dir = path.join(newDir(), 'missing')
    const log = quiet()
    expect(await restore(dir, log)).to.deep.equal([])
    expect(log.lines.warn).to.deep.equal([])
  })
})
