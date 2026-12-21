'use strict'

/* global describe, it, before, after */
const EventEmitter = require('events')
const { assert } = require('chai')
const { VrpcAdapter, VrpcAgent, VrpcClient } = require('../../index')
const RoutingBroker = require('./routingBroker')

// An info that is taken back reaches the clients that are connected (#99,
// CL-13). A zero-length retained message clears an agent info or a class
// info: an agent that unregisters sends it, an agent that no longer offers a
// class, a client that unregisters an agent. The broker routes it to every
// subscriber, and a running client dropped it: the agent, or the class,
// stayed in its lists until it connected anew, and nothing told that it
// went - while a client that connected afterwards never heard of it.

const DOMAIN = 'test.cleared'
const quiet = { debug () {}, info () {}, warn () {}, error () {} }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (predicate, ms = 6000) => {
  const end = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(10)
  }
}
const failure = async fn => {
  try {
    await fn()
  } catch (err) {
    return err
  }
  throw new Error('the call did not fail')
}

class Sundial extends EventEmitter {
  hour () {
    return 12
  }
}

// instances are the process's, as the adapter is: named as no other spec's
const S1 = 'cleared-s1'
const S2 = 'cleared-s2'
const MINE = 'cleared-mine'

describe('an info that is taken back', function () {
  this.timeout(30000)
  let broker
  let one
  let two
  const agents = []
  const clients = []

  // The agents that come and go are made before a1, which stays: the
  // adapter is one for the process and sends what it sends on its own - an
  // event, a promise's result - through the agent that was made last
  const waiting = { a2: [], a3: [] }
  const make = name => {
    const agent = new VrpcAgent({ domain: DOMAIN, agent: name, broker: broker.url, log: quiet })
    agents.push(agent)
    return agent
  }
  const serve = async name => {
    const agent = waiting[name].shift()
    await agent.serve()
    return agent
  }

  const connect = async (options = {}) => {
    const client = new VrpcClient({
      domain: DOMAIN,
      broker: broker.url,
      timeout: 600,
      log: quiet,
      ...options
    })
    client.on('error', () => {})
    clients.push(client)
    await client.connect()
    return client
  }

  // what a client tells of agents, classes and instances that go
  const told = client => {
    const events = []
    client.on('instanceGone', (instances, { agent, className }) =>
      events.push(['instanceGone', agent, className, [...instances].sort()])
    )
    client.on('classGone', ({ domain, agent, className }) => {
      assert.strictEqual(domain, DOMAIN)
      events.push(['classGone', agent, className])
    })
    client.on('agentGone', ({ domain, agent }) => {
      assert.strictEqual(domain, DOMAIN)
      events.push(['agentGone', agent])
    })
    return events
  }

  before(async () => {
    // registered here, not as the file loads: the adapter is one for all
    // the specs of a run, and what they list depends on what came before
    VrpcAdapter.register(Sundial)
    broker = await new RoutingBroker().start()
    waiting.a2.push(make('a2'))
    waiting.a3.push(make('a3'), make('a3'))
    await make('a1').serve()
    one = await connect()
    two = await connect()
  })

  after(async () => {
    for (const client of clients) await client.end()
    for (const agent of agents) await agent.end()
    await broker.stop()
    for (const instance of [S1, S2, MINE]) VrpcAdapter.delete(instance)
  })

  describe('an agent info', () => {
    it('makes every connected client forget an agent another client unregistered', async () => {
      const agent = await serve('a2')
      await until(() => one.getAvailableAgents().includes('a2') && two.getAvailableAgents().includes('a2'))
      const classes = two.getAvailableClasses({ agent: 'a2' }).sort()
      assert.include(classes, 'Sundial')
      await agent.end()
      const offline = client => client.getSystemInformation().a2.status === 'offline'
      await until(() => offline(one) && offline(two))
      assert.includeMembers(two.getAvailableAgents({ mustBeOnline: false }), ['a1', 'a2'])

      const toldOne = told(one)
      const toldTwo = told(two)
      assert.isTrue(await one.unregisterAgent('a2'))
      // gone at once for the client that unregistered it
      assert.notProperty(one.getSystemInformation(), 'a2')
      await until(() => !('a2' in two.getSystemInformation()))
      assert.deepEqual(two.getAvailableAgents({ mustBeOnline: false }), ['a1'])
      assert.deepEqual(two.getAvailableClasses({ agent: 'a2', mustBeOnline: false }), [])

      for (const events of [toldOne, toldTwo]) {
        // each class of it, then the agent: once, though the cleared infos
        // reach the client that sent them as well
        await sleep(200)
        assert.deepEqual(events[events.length - 1], ['agentGone', 'a2'])
        assert.lengthOf(events.filter(([name]) => name === 'agentGone'), 1)
        assert.deepEqual(
          events.filter(([name]) => name === 'classGone').map(([, , className]) => className).sort(),
          classes
        )
      }
      assert.deepEqual(broker.retainedUnder(`${DOMAIN}/a2/`), [])
    })

    it('shows a client that connects afterwards what the older ones see', async () => {
      const three = await connect()
      await until(() => three.getAvailableAgents().includes('a1'))
      await sleep(200)
      assert.deepEqual(three.getAvailableAgents({ mustBeOnline: false }), ['a1'])
      assert.deepEqual(
        three.getAvailableAgents({ mustBeOnline: false }),
        two.getAvailableAgents({ mustBeOnline: false })
      )
    })

    it('makes them forget an agent that unregisters as it ends (AG-5)', async () => {
      const agent = await serve('a3')
      await until(() => two.getAvailableAgents().includes('a3'))
      const events = told(two)
      const statuses = []
      two.on('agent', ({ agent, status }) => {
        if (agent === 'a3') statuses.push(status)
      })
      await agent.end({ unregister: true })
      await until(() => events.some(([name, agent]) => name === 'agentGone' && agent === 'a3'))
      // it said offline before it took its info back
      assert.deepEqual(statuses, ['offline'])
      assert.notProperty(two.getSystemInformation(), 'a3')
      assert.notInclude(two.getAvailableAgents({ mustBeOnline: false }), 'a3')
    })

    it('takes an agent that serves again for a new one', async () => {
      const agent = await serve('a3')
      await until(() => two.getAvailableAgents().includes('a3'))
      assert.include(two.getAvailableClasses({ agent: 'a3' }), 'Sundial')
      await agent.end({ unregister: true })
      await until(() => !('a3' in two.getSystemInformation()))
    })
  })

  describe('a class info', () => {
    let dial
    const lost = []
    const got = []
    const each = (...args) => got.push(args)
    const all = (...args) => got.push(args)
    let events

    // as an agent clears the class info of a class it no longer offers
    // (AG-5, AG-12), on the topic each client reads
    const clear = className => {
      for (const info of ['__classInfoConcise__', '__classInfo__']) {
        broker.inject(`${DOMAIN}/a1/${className}/${info}`, '', { retain: true })
      }
    }

    before(async () => {
      await one.create({ agent: 'a1', className: 'Sundial', instance: S1 })
      await one.create({ agent: 'a1', className: 'Sundial', instance: S2 })
      await until(() => two.getAvailableInstances({ agent: 'a1', className: 'Sundial' }).length === 2)
      dial = await two.getInstance(S1, { agent: 'a1', className: 'Sundial' })
      assert.isTrue(await dial.on('noon', each))
      await two.callAll({ agent: 'a1', className: 'Sundial', functionName: 'on', args: ['dusk', all] })
      await two.create({ agent: 'a1', className: 'Sundial', instance: MINE, isIsolated: true })
      assert.lengthOf(two.getSubscriptions(), 2)
      two.on('lost', (id, reason, info) => lost.push([reason, info.instance || null, info.callAll]))
      events = told(two)
    })

    it('takes the class and its instances off the lists, and tells', async () => {
      assert.include(two.getAvailableClasses({ agent: 'a1' }), 'Sundial')
      clear('Sundial')
      await until(() => events.some(([name]) => name === 'classGone'))
      assert.notInclude(two.getAvailableClasses({ agent: 'a1' }), 'Sundial')
      assert.deepEqual(two.getAvailableInstances({ agent: 'a1', className: 'Sundial' }), [])
      assert.deepEqual(two.getAvailableMemberFunctions({ agent: 'a1', className: 'Sundial' }), [])
      assert.notProperty(two.getSystemInformation().a1.classes, 'Sundial')
      // its instances first, then the class; the agent stays
      assert.deepEqual(events, [
        ['instanceGone', 'a1', 'Sundial', [S1, S2]],
        ['classGone', 'a1', 'Sundial']
      ])
      assert.include(two.getAvailableAgents(), 'a1')
    })

    it('loses what the client had subscribed on its instances and on the class', async () => {
      assert.deepEqual(lost.sort(), [
        ['classGone', null, true],
        ['instanceGone', S1, false]
      ])
      assert.deepEqual(two.getSubscriptions(), [])
      VrpcAdapter.getInstance(S1).emit('noon', 1)
      VrpcAdapter.getInstance(S2).emit('dusk', 2)
      await sleep(200)
      assert.deepEqual(got, [])
    })

    it('says of a create on the class that the agent offers no such class', async () => {
      const err = await failure(() => two.create({ agent: 'a1', className: 'Sundial', instance: 'cleared-s3' }))
      assert.match(
        err.message,
        /^Connection to class "Sundial" on agent "a1" and domain "test\.cleared" timed out \(> 600 ms\): agent "a1" is online and offers no class "Sundial" \(it offers: /
      )
    })

    it('finds none of its instances any more, the client\'s own isolated one included', async () => {
      for (const instance of [S1, MINE]) {
        const err = await failure(() => two.getInstance(instance, { agent: 'a1', noWait: true }))
        assert.strictEqual(err.message, `Could not find instance: ${instance}`)
      }
    })

    it('says nothing twice, and nothing of a class the client never listed', async () => {
      const before = events.length
      clear('Sundial')
      clear('NoSuchClass')
      await sleep(200)
      assert.lengthOf(events, before)
    })

    it('lists the class again once its agent announces it again', async () => {
      // what a class info says is what is: registered again, the class is
      // announced with the instances it has
      VrpcAdapter.register(Sundial)
      await until(() => two.getAvailableClasses({ agent: 'a1' }).includes('Sundial'))
      assert.sameMembers(two.getAvailableInstances({ agent: 'a1', className: 'Sundial' }), [S1, S2])
      assert.strictEqual(await dial.hour(), 12)
    })
  })
})
