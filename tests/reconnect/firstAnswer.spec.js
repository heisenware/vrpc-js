'use strict'

/* global describe, it, beforeEach, afterEach */
const { assert } = require('chai')
const { VrpcAdapter, VrpcAgent, VrpcClient } = require('../../index')
const RoutingBroker = require('../subscriptions/routingBroker')

// A client receives its answers on its connection id, a topic it subscribes
// after the broker accepted the connection. A request it publishes before
// that subscription is in force is answered into the void (QoS 0, a clean
// session): the call waits out its timeout. A broker that authorizes every
// SUBSCRIBE before it takes effect (a web hook) opens that window wide -
// seen in production as the first call of a fresh client, now and then
// unanswered. A request leaves once its answer can arrive.

const DOMAIN = 'test.first'
const TIMEOUT = 4000
// how long a SUBSCRIBE of the client takes to come into force
const DELAY = 300
const quiet = { debug () {}, info () {}, warn () {}, error () {} }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (predicate, ms = 3000) => {
  const end = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(10)
  }
}

class Door {
  static knock () {
    return 'answered'
  }

  open () {
    return 'opened'
  }
}

VrpcAdapter.register(Door)

describe('a request leaves once its answer can arrive', function () {
  this.timeout(TIMEOUT * 3)
  let broker
  let agent
  let client

  // the topic filters the client's subscriptions have in force at the broker
  const inForce = () => broker.subscriptionsOf(client._mqttClientId)
  const inbox = () => [client.getConnectionId(), `${client.getConnectionId()}/+`]

  beforeEach(async () => {
    broker = await new RoutingBroker().start()
    agent = new VrpcAgent({ domain: DOMAIN, agent: 'a1', broker: broker.url, log: quiet })
    await agent.serve()
    client = new VrpcClient({ domain: DOMAIN, broker: broker.url, timeout: TIMEOUT, log: quiet })
    client.on('error', () => {})
    // the agent's subscriptions stand; the client's take their time
    broker.subscribeDelay = (filter, clientId) =>
      clientId === client._mqttClientId ? DELAY : 0
  })

  afterEach(async () => {
    await client.end()
    await agent.end()
    await broker.stop()
    await VrpcAdapter.delete('d1')
  })

  it('connect() resolves once the inbox is subscribed', async () => {
    await client.connect()
    for (const filter of inbox()) assert.include(inForce(), filter)
  })

  it('knows the agents and classes the broker retains once connect() resolves', async () => {
    // a broker that delivers a subscription's retained messages before it
    // answers the next SUBSCRIBE, as this one does: the inbox comes last
    await client.connect()
    assert.deepEqual(client.getAvailableAgents(), ['a1'])
    // (the adapter serves the classes every spec of this run registered)
    assert.include(client.getAvailableClasses({ agent: 'a1' }), 'Door')
  })

  it('a second connect() waits for the subscriptions under way', async () => {
    const first = client.connect()
    await new Promise(resolve => client.once('connect', resolve))
    await client.connect()
    for (const filter of inbox()) assert.include(inForce(), filter)
    await first
  })

  it("answers a fresh client's first call", async () => {
    await client.connect()
    const answer = await client.callStatic({ agent: 'a1', className: 'Door', functionName: 'knock' })
    assert.strictEqual(answer, 'answered')
  })

  it("answers a call made as soon as the client reports 'connect'", async () => {
    const answered = new Promise((resolve, reject) => {
      client.once('connect', () => {
        client
          .callStatic({ agent: 'a1', className: 'Door', functionName: 'knock' })
          .then(resolve, reject)
      })
    })
    await client.connect()
    assert.strictEqual(await answered, 'answered')
  })

  describe('after the connection was lost', () => {
    let proxy

    beforeEach(async () => {
      // the first connection subscribes at once, the next one takes its time
      const delay = broker.subscribeDelay
      broker.subscribeDelay = null
      await client.connect()
      proxy = await client.create({ agent: 'a1', className: 'Door', instance: 'd1' })
      broker.subscribeDelay = delay
      broker.cut(client._mqttClientId)
      await until(() => !client._isConnected())
    })

    it("answers a call made as soon as the client reports 'connect' again", async () => {
      await new Promise(resolve => client.once('connect', resolve))
      const answer = await client.callStatic({ agent: 'a1', className: 'Door', functionName: 'knock' })
      assert.strictEqual(answer, 'answered')
    })

    it('answers a call a proxy made while the client was offline', async () => {
      const answer = await proxy.open()
      assert.strictEqual(answer, 'opened')
      for (const filter of inbox()) assert.include(inForce(), filter)
    })

    it('never sends a call whose time ran out while the client was offline', async () => {
      // the client is back in about a second, and its inbox later still
      client._timeout = 500
      let error
      await proxy.open().catch(err => { error = err })
      assert.match(error.message, /^Function call "d1::open\(\)" on agent "a1" timed out \(> 500 ms\)$/)
      await until(() => client._isConnected() && client._inboxReady)
      await sleep(200)
      // the caller has its answer: nothing executes behind its back
      assert.isEmpty(broker.publishedOn(`${DOMAIN}/a1/Door/d1/open`))
    })
  })
})
