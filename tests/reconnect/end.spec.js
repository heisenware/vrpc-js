'use strict'

/* global describe, it, beforeEach, afterEach */
const { assert } = require('chai')
const { VrpcAdapter, VrpcAgent, VrpcClient } = require('../../index')
const VrpcBrowserAdapter = require('../../vrpc/VrpcBrowserAdapter')
const VrpcBrowserAgent = require('../../vrpc/VrpcBrowserAgent')
const FakeBroker = require('./fakeBroker')
const RoutingBroker = require('../subscriptions/routingBroker')

// end() is final. A client ends without logging in again, whatever became
// of its transport before, and without throwing what goes wrong with it
// meanwhile; an agent that begins to end executes nothing more, though
// mqtt.js still delivers what arrives while it disconnects.

const DOMAIN = 'test.end'
const quiet = { debug () {}, info () {}, warn () {}, error () {} }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (predicate, ms = 3000) => {
  const end = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(10)
  }
}

describe('a client that ends', function () {
  this.timeout(10000)
  let broker
  let client

  const newClient = () => {
    client = new VrpcClient({
      domain: DOMAIN,
      broker: broker.url,
      username: 'someone',
      password: 'secret',
      timeout: 2000,
      log: quiet
    })
    client.on('error', () => {})
    return client
  }

  afterEach(async () => {
    if (client) await client.end().catch(() => {})
    client = null
    await broker.stop()
  })

  it('logs in no more once its transport was ended directly', async () => {
    broker = await new FakeBroker().start()
    await newClient().connect()
    assert.strictEqual(broker.connects.length, 1)
    // what a consumer that gives up on a connection may do
    await new Promise(resolve => client._client.end(true, {}, resolve))
    await client.end()
    await sleep(1500)
    assert.strictEqual(broker.connects.length, 1, 'a CONNECT after end()')
  })

  it('logs in no more once its refused transport was ended directly', async () => {
    broker = await new FakeBroker({ accept: () => false }).start()
    newClient().connect({ keepTrying: true }).catch(() => {})
    await until(() => broker.connects.length === 1)
    // a refused login, given up on before end()
    await new Promise(resolve => client._client.end(true, {}, resolve))
    await client.end()
    await sleep(1500)
    assert.strictEqual(broker.connects.length, 1, 'a CONNECT after end()')
  })

  // end() removes every listener, and an 'error' nobody listens to is
  // thrown: out of a socket, where no caller can catch it, it ended the
  // process. mocha fails the test that runs when that happens

  it('throws nothing when its connection is reset while it closes', async () => {
    broker = await new FakeBroker().start()
    await newClient().connect()
    const errors = []
    client.on('error', err => errors.push(err))
    const connection = client._client
    let reset
    connection.on('error', err => { reset = err })
    const ended = client.end()
    broker.reset()
    await ended
    await sleep(100)
    assert.strictEqual(reset && reset.code, 'ECONNRESET', 'the reset arrived')
    // the listeners that end() removed hear nothing of it
    assert.deepEqual(errors, [])
  })

  it('throws nothing when the attempt it gave up on fails after its end', async () => {
    broker = await new FakeBroker().start()
    await broker.stop()
    newClient().connect({ keepTrying: true }).catch(() => {})
    const connection = client._client
    let refused
    connection.on('error', err => { refused = err })
    // nothing stands yet, so there is nothing to wait for
    await client.end()
    assert.isUndefined(refused, 'ended before the attempt failed')
    await until(() => refused)
    assert.strictEqual(refused.code, 'ECONNREFUSED')
  })
})

describe('an agent that ends', function () {
  this.timeout(10000)

  let rings = 0
  class Bell {
    static ring () {
      rings++
      return rings
    }
  }
  VrpcAdapter.register(Bell)
  VrpcBrowserAdapter.registerClass(Bell)

  for (const [kind, Agent] of [['node', VrpcAgent], ['browser', VrpcBrowserAgent]]) {
    describe(`(${kind})`, () => {
      let broker
      let agent

      beforeEach(async () => {
        rings = 0
        broker = await new RoutingBroker().start()
        agent = new Agent({ domain: DOMAIN, agent: 'a1', broker: broker.url, log: quiet })
        await agent.serve()
      })

      afterEach(async () => {
        await broker.stop()
      })

      it('executes no call that arrives once it began to end', async () => {
        const request = `${DOMAIN}/a1/Bell/__static__/ring`
        // a call reaches the agent right as it announces that it goes
        broker.rewrite = (topic, json) => {
          if (topic !== `${DOMAIN}/a1/__agentInfo__` || json.status !== 'offline') return
          broker.rewrite = null
          broker.inject(
            request,
            JSON.stringify({ a: [], i: 'c1-1', s: `${DOMAIN}/c1/0123456789abcdef`, v: 4 })
          )
        }
        await agent.end()
        await sleep(200)
        assert.lengthOf(broker.publishedOn(request), 1, 'the call was sent')
        assert.strictEqual(rings, 0, 'the call was executed')
      })

      it('executes the calls that arrive while it serves', async () => {
        const request = `${DOMAIN}/a1/Bell/__static__/ring`
        broker.inject(
          request,
          JSON.stringify({ a: [], i: 'c1-1', s: `${DOMAIN}/c1/0123456789abcdef`, v: 4 })
        )
        await until(() => rings === 1)
        await agent.end()
      })
    })
  }
})
