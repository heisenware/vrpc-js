'use strict'

/* global describe, it, beforeEach, afterEach */
const { assert } = require('chai')
const EventEmitter = require('events')
const { VrpcAdapter, VrpcAgent, VrpcClient } = require('../../index')
const VrpcBrowserAdapter = require('../../vrpc/VrpcBrowserAdapter')
const VrpcBrowserAgent = require('../../vrpc/VrpcBrowserAgent')
const PresenceCheck = require('../../vrpc/PresenceCheck')
const RoutingBroker = require('../subscriptions/routingBroker')

// An agent learns that a client connection went from its will alone, a
// single message nobody keeps. A will that goes out while the agent is away
// from the broker is lost, and a broker that restarts publishes none: the
// connection's isolated instances and subscriptions stayed on the agent for
// good, and nobody was told it had gone. Now, after every connection but its
// first, the agent gives each connection it watches a window to show that it
// is still there: any request does, and the agent probes those that stay
// silent. One that answered a probe before and shows nothing within the
// window is treated as its will would have it (protocol, section 8.3).

const DOMAIN = 'test.presence'
const WINDOW = 600
const quiet = { debug () {}, info () {}, warn () {}, error () {} }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (predicate, ms = 4000) => {
  const end = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await sleep(10)
  }
}
class Chime extends EventEmitter {
  ring () {
    this.emit('rung', 'ding')
    return true
  }
}

VrpcAdapter.register(Chime)
VrpcBrowserAdapter.registerClass(Chime)

describe('the presence of a client after the agent was away (protocol 4)', function () {
  this.timeout(15000)

  for (const [kind, Agent, Adapter] of [
    ['node', VrpcAgent, VrpcAdapter],
    ['browser', VrpcBrowserAgent, VrpcBrowserAdapter]
  ]) {
    describe(`(${kind})`, () => {
      let broker
      let agent
      let clients
      // clientGone as the agent told it: [{ connectionId, clientId }]
      let gone

      const exists = instance => {
        try {
          Adapter.getInstance(instance)
          return true
        } catch (err) {
          return false
        }
      }

      const newClient = async () => {
        const client = new VrpcClient({ domain: DOMAIN, broker: broker.url, timeout: 3000, log: quiet })
        client.on('error', () => {})
        await client.connect()
        clients.push(client)
        return client
      }

      // the answers to probes a connection gave
      const answersOf = client =>
        broker
          .publishedOn(`${DOMAIN}/a1/+/__static__/__present__`)
          .filter(({ payload }) => JSON.parse(payload).s === client.getConnectionId())

      // the probes the agent sent a connection
      const probesOf = client => broker.publishedOn(`${client.getConnectionId()}/__probe__`)

      // the events that went to a connection (not its probes, nor its will)
      const eventsOf = client =>
        broker
          .publishedOn(`${client.getConnectionId()}/+`)
          .filter(({ topic }) => !/\/(__probe__|__clientInfo__)$/.test(topic))

      // the agent loses its connection; meanwhile `leaving` go without coming
      // back, their wills unheard; the agent connects anew
      const agentAway = async (leaving = []) => {
        const closed = new Promise(resolve => agent.once('close', resolve))
        broker.cut(agent._mqttClientId)
        await closed
        for (const client of leaving) await leave(client)
        await new Promise(resolve => agent.once('connect', resolve))
      }

      // a client goes for good, its connection broken (the will goes out)
      const leave = async client => {
        broker.cut(client._mqttClientId)
        await until(() => !client._isConnected())
        await client.end()
      }

      beforeEach(async () => {
        broker = await new RoutingBroker().start()
        agent = new Agent({
          domain: DOMAIN,
          agent: 'a1',
          broker: broker.url,
          log: quiet,
          presenceWindow: WINDOW
        })
        gone = []
        agent.on('clientGone', (connectionId, { clientId }) => gone.push({ connectionId, clientId }))
        await agent.serve()
        clients = []
      })

      afterEach(async () => {
        for (const client of clients) await client.end()
        await agent.end()
        await broker.stop()
        for (const instance of ['b1', 'iso1', 'iso2']) Adapter.delete(instance)
      })

      it('probes a connection once when it starts holding something, and learns that it answers', async () => {
        const client = await newClient()
        await client.create({ agent: 'a1', className: 'Chime', instance: 'iso1', isIsolated: true })
        await until(() => answersOf(client).length === 1)
        assert.lengthOf(probesOf(client), 1)
        // the answer names whom the connection belongs to
        assert.deepEqual(JSON.parse(answersOf(client)[0].payload).a, [client._vrpcClientId])
      })

      it('treats a connection that held a subscription and went meanwhile as gone', async () => {
        const owner = await newClient()
        const leaving = await newClient()
        const bell = await owner.create({ agent: 'a1', className: 'Chime', instance: 'b1' })
        const proxy = await leaving.getInstance('b1', { agent: 'a1', className: 'Chime' })
        await proxy.on('rung', () => {})
        await until(() => answersOf(leaving).length === 1)
        await bell.ring()
        await until(() => eventsOf(leaving).length === 1)

        await agentAway([leaving])
        assert.isEmpty(gone, 'nothing is judged before the window ran out')
        await until(() => gone.length === 1, WINDOW + 2000)
        assert.deepEqual(gone, [
          { connectionId: leaving.getConnectionId(), clientId: leaving._vrpcClientId }
        ])
        // its subscription is withdrawn: no event goes to its dead inbox
        await bell.ring()
        await sleep(100)
        assert.lengthOf(eventsOf(leaving), 1)
      })

      it('deletes the isolated instance of a connection that went meanwhile', async () => {
        const leaving = await newClient()
        await leaving.create({ agent: 'a1', className: 'Chime', instance: 'iso1', isIsolated: true })
        await until(() => answersOf(leaving).length === 1)

        await agentAway([leaving])
        await until(() => gone.length === 1, WINDOW + 2000)
        assert.strictEqual(gone[0].connectionId, leaving.getConnectionId())
        assert.isFalse(exists('iso1'))
        // probed after the reconnect, three times over the window, in vain
        assert.lengthOf(probesOf(leaving), 4)
      })

      it('leaves the connections that are still there untouched', async () => {
        const listening = await newClient()
        const holding = await newClient()
        await listening.create({ agent: 'a1', className: 'Chime', instance: 'b1' })
        const heard = []
        const bell = await listening.getInstance('b1', { agent: 'a1', className: 'Chime' })
        await bell.on('rung', value => heard.push(value))
        await holding.create({ agent: 'a1', className: 'Chime', instance: 'iso1', isIsolated: true })
        await until(() => answersOf(listening).length === 1 && answersOf(holding).length === 1)

        await agentAway()
        await sleep(WINDOW + 400)
        assert.isEmpty(gone)
        // the holder of an isolated instance has nothing to declare again: it
        // showed itself by its answer to a probe
        assert.isAbove(answersOf(holding).length, 1)
        assert.isTrue(exists('iso1'))
        await bell.ring()
        await until(() => heard.length === 1)
      })

      it('after a broker restart, keeps who came back and lets go who did not', async () => {
        const back = await newClient()
        const away = await newClient()
        await back.create({ agent: 'a1', className: 'Chime', instance: 'iso1', isIsolated: true })
        await away.create({ agent: 'a1', className: 'Chime', instance: 'iso2', isIsolated: true })
        await until(() => answersOf(back).length === 1 && answersOf(away).length === 1)

        const reconnected = new Promise(resolve => agent.once('connect', resolve))
        broker.restart()
        await until(() => !away._isConnected())
        await away.end()
        await reconnected
        await until(() => gone.length === 1, WINDOW + 2000)
        assert.strictEqual(gone[0].connectionId, away.getConnectionId())
        assert.isFalse(exists('iso2'))
        await sleep(WINDOW)
        assert.lengthOf(gone, 1)
        assert.isTrue(exists('iso1'))
      })

      it('never lets go of a connection that does not answer probes', async () => {
        // a client before 3.19 does not answer
        const older = await newClient()
        older._answerProbe = () => {}
        await older.create({ agent: 'a1', className: 'Chime', instance: 'iso1', isIsolated: true })
        await until(() => probesOf(older).length === 1)

        await agentAway([older])
        await sleep(WINDOW + 400)
        assert.isEmpty(gone)
        assert.isTrue(exists('iso1'))
        // asked again after the reconnect, in case it answers now
        assert.isAbove(probesOf(older).length, 1)
      })
    })
  }
})

describe('the presence window', () => {
  const W = 90
  let probed
  let judged
  let check

  beforeEach(() => {
    probed = []
    judged = []
    check = new PresenceCheck({
      window: W,
      probe: connectionId => probed.push(connectionId),
      gone: (connectionId, info) => judged.push([connectionId, info]),
      log: { info () {} }
    })
  })

  afterEach(() => check.stop())

  it('opens on every connection but the first', async () => {
    check.heard('c1', { present: true })
    check.connected(['c1'])
    await sleep(W + 30)
    assert.isEmpty(probed)
    assert.isEmpty(judged)
    check.connected(['c1'])
    await sleep(W + 30)
    assert.deepEqual(judged, [['c1', { clientId: undefined }]])
  })

  it('probes at once, after a third and after two thirds, and judges at the end', async () => {
    check.connected([])
    check.heard('c1', { present: true, clientId: 'p1' })
    check.connected(['c1'])
    assert.deepEqual(probed, ['c1'])
    await sleep(W / 3 + 15)
    assert.lengthOf(probed, 2)
    await sleep(W / 3)
    assert.lengthOf(probed, 3)
    assert.isEmpty(judged)
    await sleep(W / 3 + 15)
    assert.deepEqual(judged, [['c1', { clientId: 'p1' }]])
  })

  it('keeps who shows itself, and who never answered a probe', async () => {
    check.connected([])
    check.heard('answers', { present: true })
    check.heard('heard', { present: true })
    check.connected(['answers', 'heard', 'never'])
    check.heard('heard')
    await sleep(W + 30)
    assert.deepEqual(judged.map(([id]) => id), ['answers'])
  })

  it('judges nothing while the agent cannot hear, and opens anew on its next connection', async () => {
    check.connected([])
    check.heard('c1', { present: true })
    check.connected(['c1'])
    await sleep(W / 2)
    check.disconnected()
    await sleep(W)
    assert.isEmpty(judged)
    check.connected(['c1'])
    await sleep(W / 2)
    assert.isEmpty(judged, 'a full window again')
    await sleep(W / 2 + 30)
    assert.lengthOf(judged, 1)
  })

  it('forgets a connection whose will arrived', async () => {
    check.connected([])
    check.heard('c1', { present: true })
    check.connected(['c1'])
    check.forget('c1')
    await sleep(W + 30)
    assert.isEmpty(judged)
  })

  it('checks nothing with a window of 0', async () => {
    check = new PresenceCheck({
      window: 0,
      probe: connectionId => probed.push(connectionId),
      gone: connectionId => judged.push(connectionId),
      log: { info () {} }
    })
    check.watch('c1')
    check.heard('c1', { present: true })
    check.connected([])
    check.connected(['c1'])
    await sleep(30)
    assert.isEmpty(probed)
    assert.isEmpty(judged)
  })
})
