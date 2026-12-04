'use strict'

/* global describe, it, beforeEach, afterEach */
const { assert } = require('chai')
const { VrpcAdapter, VrpcAgent, VrpcClient } = require('../../index')
const VrpcBrowserAdapter = require('../../vrpc/VrpcBrowserAdapter')
const VrpcBrowserAgent = require('../../vrpc/VrpcBrowserAgent')
const RoutingBroker = require('../subscriptions/routingBroker')

// An agent subscribes its request topics after every connect, and announces
// itself once the broker has answered them (protocol, AG-1). After a
// reconnect mqtt.js subscribed again by itself, in one packet whose answer
// nobody heard: the agent announced itself at once, and a subscription the
// broker refused then stayed refused - unreported, never tried again (TR-7).
// Now the agent subscribes afresh itself, on every connection.
//
// The client had the same flaw.

const DOMAIN = 'test.resubscribe'
const quiet = { debug () {}, info () {}, warn () {}, error () {} }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (predicate, ms = 5000) => {
  const end = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(10)
  }
}

class Lamp {
  isOn () {
    return true
  }
}

VrpcAdapter.register(Lamp)
VrpcBrowserAdapter.registerClass(Lamp)

describe('an agent that connects anew subscribes afresh', function () {
  this.timeout(15000)

  for (const [kind, Agent, Adapter] of [
    ['node', VrpcAgent, VrpcAdapter],
    ['browser', VrpcBrowserAgent, VrpcBrowserAdapter]
  ]) {
    describe(`(${kind})`, () => {
      let broker
      let agent
      let client
      let errors

      const LAMP = `${DOMAIN}/a1/Lamp/l1/+`
      const subscriptions = () => broker.subscriptionsOf(agent._mqttClientId)

      // a request to the lamp, published at once, and what the agent answers
      const isOn = async id => {
        broker.inject(`${DOMAIN}/a1/Lamp/l1/isOn`, JSON.stringify({
          c: 'l1',
          f: 'isOn',
          a: [],
          i: id,
          s: client.getConnectionId(),
          v: 4
        }))
        const answers = () =>
          broker
            .publishedOn(client.getConnectionId())
            .map(({ payload }) => JSON.parse(payload))
            .filter(({ i }) => i === id)
        await until(() => answers().length === 1)
        return answers()[0].r
      }

      // the agent loses its connection and connects anew
      const reconnect = async () => {
        const closed = new Promise(resolve => agent.once('close', resolve))
        broker.cut(agent._mqttClientId)
        await closed
        await new Promise(resolve => agent.once('connect', resolve))
      }

      beforeEach(async () => {
        broker = await new RoutingBroker().start()
        agent = new Agent({ domain: DOMAIN, agent: 'a1', broker: broker.url, log: quiet })
        errors = []
        agent.on('error', err => errors.push(err))
        await agent.serve()
        client = new VrpcClient({ domain: DOMAIN, broker: broker.url, timeout: 3000, log: quiet })
        client.on('error', () => {})
        await client.connect()
        await client.create({ agent: 'a1', className: 'Lamp', instance: 'l1' })
      })

      afterEach(async () => {
        await client.end()
        await agent.end()
        await broker.stop()
        Adapter.delete('l1')
      })

      it('announces itself only once the broker has answered its subscriptions (AG-1)', async () => {
        // a broker that takes its time to answer this agent
        broker.subscribeDelay = (topic, clientId) => (clientId === agent._mqttClientId ? 200 : 0)
        await reconnect()
        // the agent said it serves: what it serves is subscribed, and a
        // request published that moment is answered
        assert.include(subscriptions(), LAMP)
        assert.include(subscriptions(), `${DOMAIN}/a1/Lamp/__static__/__createShared__`)
        assert.isTrue(await isOn('at-once'))
      })

      it('reports a subscription the broker refuses then, and tries it again (TR-7)', async () => {
        let refusals = 1
        broker.refuse = (filter, clientId) =>
          clientId === agent._mqttClientId && filter === LAMP && refusals-- > 0
        await reconnect()
        assert.notInclude(subscriptions(), LAMP)
        assert.include(errors.map(err => err.code), 'SUBSCRIBE_FAILED')
        // the rest stands, and the refused one once the retry was granted
        assert.include(subscriptions(), `${DOMAIN}/a1/Lamp/__static__/__createShared__`)
        await until(() => subscriptions().includes(LAMP))
        assert.isTrue(await isOn('after-the-retry'))
      })
    })
  }
})

describe('a client that connects anew subscribes afresh', function () {
  this.timeout(15000)
  let broker
  let agent
  let client
  let errors

  // the topic filters the client's subscriptions have in force at the broker
  const inForce = () => broker.subscriptionsOf(client._mqttClientId)
  const inbox = () => [client.getConnectionId(), `${client.getConnectionId()}/+`]

  // the client loses its connection and has a new one
  const reconnect = async () => {
    const connected = new Promise(resolve => client.once('connect', resolve))
    broker.cut(client._mqttClientId)
    await connected
  }

  beforeEach(async () => {
    broker = await new RoutingBroker().start()
    agent = new VrpcAgent({ domain: DOMAIN, agent: 'a1', broker: broker.url, log: quiet })
    await agent.serve()
    client = new VrpcClient({ domain: DOMAIN, broker: broker.url, timeout: 3000, log: quiet })
    errors = []
    client.on('error', err => errors.push(err))
    await client.connect()
  })

  afterEach(async () => {
    await client.end()
    await agent.end()
    await broker.stop()
    VrpcAdapter.delete('l1')
  })

  it('counts its inbox as standing only once the broker has answered', async () => {
    broker.subscribeDelay = (filter, clientId) => (clientId === client._mqttClientId ? 200 : 0)
    await reconnect()
    // resolves once the inbox stands
    await client.connect()
    for (const filter of inbox()) assert.include(inForce(), filter)
  })

  it('reports a subscription the broker refuses then, and tries it again (TR-7)', async () => {
    await client.create({ agent: 'a1', className: 'Lamp', instance: 'l1' })
    let refusals = 1
    broker.refuse = (filter, clientId) =>
      clientId === client._mqttClientId && filter === client.getConnectionId() && refusals-- > 0
    await reconnect()
    await until(() => errors.some(err => err.code === 'SUBSCRIBE_FAILED'))
    // the retry was granted: answers arrive again
    await until(() => inForce().includes(client.getConnectionId()))
    const lamp = await client.getInstance('l1', { agent: 'a1', className: 'Lamp' })
    assert.isTrue(await lamp.isOn())
  })
})
