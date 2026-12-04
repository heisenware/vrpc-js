'use strict'

/* global describe, it, beforeEach, afterEach */
const { assert } = require('chai')
const { VrpcAdapter, VrpcAgent, VrpcClient } = require('../../index')
const RoutingBroker = require('../subscriptions/routingBroker')

// getInstance waits for an instance it cannot find yet. It waited for the
// class info that lists the instance as new - but an agent that comes back
// lists the instances it listed before, and nothing is new then: a
// getInstance made while the agent was away ran into its timeout although
// the agent returned in time. And every wait left its listener behind. Now
// the wait ends once the instance can be found, whatever brought that about.

const DOMAIN = 'test.waitForInstance'
const quiet = { debug () {}, info () {}, warn () {}, error () {} }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (predicate, ms = 5000) => {
  const end = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(10)
  }
}

class Valve {
  isOpen () {
    return true
  }
}

VrpcAdapter.register(Valve)

describe('a getInstance that waits', function () {
  this.timeout(15000)
  let broker
  let agent
  let creator
  let client

  const newClient = async timeout => {
    const one = new VrpcClient({ domain: DOMAIN, broker: broker.url, timeout, log: quiet })
    one.on('error', () => {})
    await one.connect()
    return one
  }

  const listeners = () =>
    ['class', 'agent', 'instanceNew'].map(name => client.listenerCount(name))

  // the agent loses its connection: the client learns it by the agent's will
  const agentAway = async () => {
    broker.cut(agent._mqttClientId)
    await until(() => client._agents.a1 && client._agents.a1.status === 'offline')
  }

  beforeEach(async () => {
    broker = await new RoutingBroker().start()
    agent = new VrpcAgent({ domain: DOMAIN, agent: 'a1', broker: broker.url, log: quiet })
    await agent.serve()
    creator = await newClient(3000)
    client = await newClient(3000)
  })

  afterEach(async () => {
    await creator.end()
    await client.end()
    await agent.end()
    await broker.stop()
    for (const instance of ['v1', 'v2']) VrpcAdapter.delete(instance)
  })

  it('finds an instance of an agent that was away and came back', async () => {
    await creator.create({ agent: 'a1', className: 'Valve', instance: 'v1' })
    await until(() => client.getAvailableInstances({ className: 'Valve', agent: 'a1' }).includes('v1'))
    await agentAway()
    // asked for while the agent is away, found once it is back
    const valve = await client.getInstance('v1', { agent: 'a1', className: 'Valve' })
    assert.isTrue(await valve.isOpen())
  })

  it('finds an instance that is created while it waits', async () => {
    const waiting = client.getInstance('v2')
    await sleep(100)
    await creator.create({ agent: 'a1', className: 'Valve', instance: 'v2' })
    const valve = await waiting
    assert.isTrue(await valve.isOpen())
  })

  it('gives up at the timeout when the agent stays away', async () => {
    await creator.create({ agent: 'a1', className: 'Valve', instance: 'v1' })
    await until(() => client.getAvailableInstances({ className: 'Valve', agent: 'a1' }).includes('v1'))
    await agent.end()
    await until(() => client._agents.a1.status === 'offline')
    client._timeout = 300
    let error
    await client.getInstance('v1').catch(err => { error = err })
    assert.match(error.message, /Could not find instance: v1/)
  })

  it('leaves no listener behind, found or not', async () => {
    const before = listeners()
    const waiting = client.getInstance('v2')
    await sleep(50)
    await creator.create({ agent: 'a1', className: 'Valve', instance: 'v2' })
    await waiting
    assert.deepEqual(listeners(), before)
    client._timeout = 200
    await client.getInstance('nowhere').catch(() => {})
    assert.deepEqual(listeners(), before)
  })
})
