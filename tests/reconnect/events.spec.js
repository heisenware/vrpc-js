'use strict'

/* global describe, it, beforeEach, afterEach */
const { assert } = require('chai')
const { VrpcClient } = require('../../index')
const FakeBroker = require('./fakeBroker')
const RoutingBroker = require('../subscriptions/routingBroker')

// What a client tells of its connection (#101). Its reference lists
// 'connect', 'reconnect', 'close', 'offline', 'error' and 'end', as the
// agent's does. Two of them never came: nothing forwarded the connection's
// 'close', and end() removed every listener before there was an 'end' to
// tell.

const DOMAIN = 'test.events'
const CLIENT_ID = 'events-c1'
const NAMES = ['connect', 'offline', 'close', 'reconnect', 'end']
const quiet = { debug () {}, info () {}, warn () {}, error () {} }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (predicate, ms = 6000) => {
  const end = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(10)
  }
}

describe('what a client tells of its connection', function () {
  this.timeout(15000)
  let broker
  let client
  let seen

  const newClient = options => {
    client = new VrpcClient({
      domain: DOMAIN,
      broker: broker.url,
      mqttClientId: CLIENT_ID,
      timeout: 2000,
      log: quiet,
      ...options
    })
    client.on('error', () => {})
    return client
  }

  // every event of the connection, with what it carries
  const listen = () => {
    seen = []
    for (const name of NAMES) {
      client.on(name, (...args) => {
        assert.lengthOf(args, 0, `'${name}' carries no argument`)
        seen.push(name)
      })
    }
  }

  beforeEach(() => {
    seen = []
  })

  afterEach(async () => {
    if (client) await client.end().catch(() => {})
    client = null
    await broker.stop()
  })

  it('tells a connection that is lost: offline and close, then reconnect and connect', async () => {
    broker = await new RoutingBroker().start()
    await newClient().connect()
    listen()
    broker.cut(CLIENT_ID)
    await until(() => seen.includes('connect'))
    assert.deepEqual(seen, ['offline', 'close', 'reconnect', 'connect'])
  })

  it('tells every attempt that fails with a close', async () => {
    broker = await new FakeBroker({ accept: () => false }).start()
    newClient()
    listen()
    client.connect({ keepTrying: true }).catch(() => {})
    await until(() => seen.filter(name => name === 'close').length >= 2)
    assert.notInclude(seen, 'connect')
    assert.notInclude(seen, 'end')
  })

  it('tells its end once, after the connection closed, and nothing after it', async () => {
    broker = await new RoutingBroker().start()
    await newClient().connect()
    listen()
    const others = []
    client.on('agent', info => others.push(info))
    await client.end()
    assert.deepEqual(seen, ['close', 'end'])
    await sleep(300)
    assert.deepEqual(seen, ['close', 'end'])
    assert.deepEqual(others, [])
    // nobody listens any more, but the client to its own errors
    assert.deepEqual(client.eventNames(), ['error'])
    assert.strictEqual(client.listenerCount('error'), 1)
    // ended twice is ended once
    await client.end()
    assert.deepEqual(seen, ['close', 'end'])
  })

  it('tells the end of a client that never got through, which has no connection to close', async () => {
    broker = await new FakeBroker({ accept: () => false }).start()
    newClient().connect({ keepTrying: true }).catch(() => {})
    await until(() => broker.connects.length >= 1)
    listen()
    await client.end()
    assert.deepEqual(seen, ['end'])
    await sleep(1500)
    assert.deepEqual(seen, ['end'])
  })

  it('listens to its own errors once, however often it connects', async () => {
    // every connect() added a listener: Node warned of a leak after ten
    // reconnectWithToken() calls
    broker = await new RoutingBroker().start()
    await newClient().connect()
    const listeners = client.listenerCount('error')
    for (const token of ['one', 'two', 'three']) await client.reconnectWithToken(token)
    assert.strictEqual(client.listenerCount('error'), listeners)
    assert.isTrue(client._client.connected)
  })

  it('leaves a connection made right after end() the listeners it brings', async () => {
    broker = await new RoutingBroker().start()
    await newClient().connect()
    listen()
    // not waited for: the old connection is still closing
    const ended = client.end()
    const agents = []
    client.on('agent', info => agents.push(info))
    const connected = client.connect()
    await Promise.all([ended, connected])
    await sleep(200)
    // the old listeners heard their connection end, and are gone
    assert.deepEqual(seen, ['close', 'end'])
    assert.strictEqual(client.listenerCount('end'), 0)
    // the new ones stay, the one that keeps an 'error' from throwing included
    assert.strictEqual(client.listenerCount('agent'), 1)
    assert.isAtLeast(client.listenerCount('error'), 1)
    assert.isTrue(client._client.connected)
  })
})
