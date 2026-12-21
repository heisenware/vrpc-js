'use strict'

/* global describe, it, before, after, afterEach */
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { assert } = require('chai')
const RoutingBroker = require('./routingBroker')

// vrpc-agent-js, the command that loads an adapter file and serves what it
// registers (#103). It dropped --userVersion, looked an absolute path up
// below the working directory, and reported whatever went wrong with the
// adapter - a syntax error, an exception, a module that is not installed -
// as a missing 'adapter.js'.

const DOMAIN = 'test.cli'
const ROOT = path.resolve(__dirname, '../..')
const CLI = path.join(ROOT, 'vrpc/vrpc-agent-js')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (predicate, ms = 8000) => {
  const end = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(20)
  }
}

describe('vrpc-agent-js', function () {
  this.timeout(20000)
  let broker
  let dir
  let elsewhere
  const running = new Set()

  const write = (name, source) => fs.writeFileSync(path.join(dir, name), source)

  // starts the command; `done` resolves with how it ended and what it said
  const start = (args, { cwd = dir } = {}) => {
    const child = spawn(process.execPath, [CLI, '-d', DOMAIN, '-b', broker.url, ...args], { cwd })
    const said = { stdout: '', stderr: '' }
    child.stdout.on('data', data => { said.stdout += data })
    child.stderr.on('data', data => { said.stderr += data })
    running.add(child)
    const done = new Promise(resolve => {
      child.on('exit', code => {
        running.delete(child)
        resolve({ code, ...said })
      })
    })
    return { child, done }
  }

  const agentInfo = agent => {
    const infos = broker.publishedOn(`${DOMAIN}/${agent}/__agentInfo__`)
    return infos.length > 0 ? JSON.parse(infos[infos.length - 1].payload) : null
  }
  const serves = agent => {
    const info = agentInfo(agent)
    return !!info && info.status === 'online'
  }
  const classes = agent =>
    broker
      .publishedOn(`${DOMAIN}/${agent}/+/__classInfoConcise__`)
      .map(({ payload }) => JSON.parse(payload).className)

  before(async () => {
    broker = await new RoutingBroker().start()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrpc-cli-'))
    elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'vrpc-cli-cwd-'))
    const vrpc = JSON.stringify(path.join(ROOT, 'index.js'))
    for (const name of ['adapter.js', 'other.js']) {
      write(
        name,
        `const { VrpcAdapter } = require(${vrpc})\n` +
        'class Lathe { turn () { return 1 } }\n' +
        'VrpcAdapter.register(Lathe)\n'
      )
    }
    write('throwing.js', "throw new Error('database password missing')\n")
    write('broken.js', 'const lathe = {\n  speed: 1,,\n}\n')
    write('needy.js', "require('a-module-nobody-installed')\n")
  })

  afterEach(async () => {
    for (const child of running) child.kill('SIGKILL')
    await until(() => running.size === 0)
  })

  after(async () => {
    await broker.stop()
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(elsewhere, { recursive: true, force: true })
  })

  it('serves the adapter of the working directory, and announces the version it was given', async () => {
    start(['-a', 'versioned', '-V', '1.2.3'])
    await until(() => serves('versioned'))
    assert.strictEqual(agentInfo('versioned').version, '1.2.3')
    assert.include(classes('versioned'), 'Lathe')
  })

  it('announces an empty version when it was given none', async () => {
    start(['-a', 'plain', '-f', 'other.js'])
    await until(() => serves('plain'))
    assert.strictEqual(agentInfo('plain').version, '')
  })

  it('loads a file given by its absolute path, wherever it is started', async () => {
    start(['-a', 'absolute', '-f', path.join(dir, 'other.js')], { cwd: elsewhere })
    await until(() => serves('absolute'))
    assert.include(classes('absolute'), 'Lathe')
  })

  it('names a missing file as it was given', async () => {
    for (const [file, cwd] of [['nowhere.js', dir], [path.join(dir, 'nowhere.js'), elsewhere]]) {
      const { code, stderr } = await start(['-a', 'missing', '-f', file], { cwd }).done
      assert.strictEqual(code, 1)
      assert.strictEqual(stderr.trim(), `Could not find '${file}' file`)
    }
    // the default file as well
    const { code, stderr } = await start(['-a', 'missing'], { cwd: elsewhere }).done
    assert.strictEqual(code, 1)
    assert.strictEqual(stderr.trim(), "Could not find './adapter.js' file")
    assert.isNull(agentInfo('missing'))
  })

  it('ends with the adapter\'s own error when the adapter throws', async () => {
    const { code, stderr } = await start(['-a', 'failing', '-f', 'throwing.js']).done
    assert.strictEqual(code, 1)
    assert.include(stderr, 'Error: database password missing')
    // with its stack: where it was thrown
    assert.include(stderr, path.join(dir, 'throwing.js'))
    assert.notInclude(stderr, 'Could not find')
    assert.isNull(agentInfo('failing'))
  })

  it('shows a syntax error of the adapter for what it is', async () => {
    const { code, stderr } = await start(['-a', 'failing', '-f', 'broken.js']).done
    assert.strictEqual(code, 1)
    assert.include(stderr, 'SyntaxError')
    assert.include(stderr, path.join(dir, 'broken.js'))
    assert.notInclude(stderr, 'Could not find')
  })

  it('names the module an adapter requires and does not find, not the adapter', async () => {
    const { code, stderr } = await start(['-a', 'failing', '-f', 'needy.js']).done
    assert.strictEqual(code, 1)
    assert.include(stderr, "Cannot find module 'a-module-nobody-installed'")
    assert.notInclude(stderr, "Could not find 'needy.js' file")
  })
})
