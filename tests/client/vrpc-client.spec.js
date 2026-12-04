'use strict'

/* global describe, context, before, after, afterEach, it */
const { VrpcClient } = require('../../index')
const assert = require('assert')
const sinon = require('sinon')
const Dockerode = require('dockerode')
const EventEmitter = require('events')

describe('vrpc-client', () => {
  /*******************************
   * construction and connection *
   *******************************/
  describe('construction and connection', () => {
    it('should not construct using bad parameters', async () => {
      assert.throws(
        () => new VrpcClient({ broker: 'mqtt://doesNotWork:1883' }),
        {
          message: 'The domain must be specified'
        }
      )
      assert.throws(
        () =>
          new VrpcClient({
            broker: 'mqtt://doesNotWork:1883',
            domain: '*'
          }),
        {
          message:
            'The domain must NOT contain any of those characters: "+", "/", "#", "*"'
        }
      )
      assert.throws(
        () =>
          new VrpcClient({
            broker: 'mqtt://doesNotWork:1883',
            domain: 'a/b'
          }),
        {
          message:
            'The domain must NOT contain any of those characters: "+", "/", "#", "*"'
        }
      )
    })
    it('should not connect when constructed using bad broker under default timeout', async () => {
      const client = new VrpcClient({
        broker: 'mqtt://doesNotWork:1883',
        domain: 'test.vrpc'
      })
      await assert.rejects(async () => client.connect(), {
        message: 'Connection trial timed out (> 12000 ms)'
      })
    })
    it('should not connect when constructed using bad broker under different timeout', async () => {
      const client = new VrpcClient({
        broker: 'mqtt://doesNotWork:1883',
        domain: 'test.vrpc',
        timeout: 1000
      })
      await assert.rejects(async () => client.connect(), {
        message: 'Connection trial timed out (> 1000 ms)'
      })
    })
    context('when constructed using good parameters and broker', () => {
      let client
      it('should connect', async () => {
        const connectSpy = sinon.spy()
        client = new VrpcClient({
          broker: 'mqtt://broker',
          domain: 'test.vrpc'
        })
        client.once('connect', connectSpy)
        await client.connect()
        assert(connectSpy.calledOnce)
      })
      it('should provide a proper client id', () => {
        const clientId = client.getClientId()
        assert.strictEqual(typeof clientId, 'string')
        assert(clientId.split('/').length, 3)
      })
      it('should end', async () => {
        await client.end()
      })
    })
    context(
      'when constructed using good parameters, identity and broker',
      () => {
        let client
        it('should connect', async () => {
          const connectSpy = sinon.spy()
          client = new VrpcClient({
            broker: 'mqtt://broker',
            domain: 'test.vrpc',
            identity: 'Test Client'
          })
          client.once('connect', connectSpy)
          await client.connect()
          assert(connectSpy.calledOnce)
        })
        it('should provide a proper client id', () => {
          const clientId = client.getClientId()
          assert.strictEqual(typeof clientId, 'string')
          const [domain, hostname, identity] = clientId.split('/')
          assert.equal(domain, 'test.vrpc')
          assert.equal(hostname, 'client')
          assert.equal(identity, 'Test Client')
        })
        it('should provide a connection id of domain, mqtt client id and a secret', () => {
          const clientId = client.getClientId()
          const connectionId = client.getConnectionId()
          assert.notStrictEqual(connectionId, clientId)
          const [domain, mqttClientId, secret] = connectionId.split('/')
          assert.strictEqual(domain, 'test.vrpc')
          assert.strictEqual(mqttClientId, client._client.options.clientId)
          assert.strictEqual(secret.length, 16)
          assert.strictEqual(connectionId.split('/').length, 3)
        })
        it('should end', async () => {
          await client.end()
        })
      }
    )
    context('when constructed without identity', () => {
      it('should still tell connection id and client id apart', () => {
        const client = new VrpcClient({
          broker: 'mqtt://broker',
          domain: 'test.vrpc'
        })
        assert.notStrictEqual(client.getConnectionId(), client.getClientId())
        assert.strictEqual(client.getConnectionId().split('/').length, 3)
        assert.strictEqual(client.getClientId().split('/').length, 3)
      })
      it('should give two clients two secrets', () => {
        const options = { broker: 'mqtt://broker', domain: 'test.vrpc' }
        const a = new VrpcClient(options)
        const b = new VrpcClient(options)
        assert.notStrictEqual(a.getConnectionId(), b.getConnectionId())
      })
    })
    context('when two clients share one identity', () => {
      it('should share the client id but not the connection id', () => {
        const options = {
          broker: 'mqtt://broker',
          domain: 'test.vrpc',
          identity: 'app1:erwin'
        }
        const client1 = new VrpcClient(options)
        const client2 = new VrpcClient(options)
        assert.strictEqual(client1.getClientId(), client2.getClientId())
        assert.notStrictEqual(
          client1.getConnectionId(),
          client2.getConnectionId()
        )
      })
    })
    context('when constructed custom MQTT clientId', () => {
      let client
      it('should connect', async () => {
        const connectSpy = sinon.spy()
        client = new VrpcClient({
          broker: 'mqtt://broker',
          domain: 'test.vrpc',
          mqttClientId: 'myMqttClientId'
        })
        client.once('connect', connectSpy)
        await client.connect()
        assert(connectSpy.calledOnce)
      })
      it('should use the custom MQTT client id', () => {
        assert.equal(client._client.options.clientId, 'myMqttClientId')
      })
      it('should carry it in the connection id', () => {
        assert(client.getConnectionId().startsWith('test.vrpc/myMqttClientId/'))
      })
      it('should end', async () => {
        await client.end()
      })
    })
    context('when constructed with an mqtt client id that is no plain topic segment', () => {
      it('should refuse it', () => {
        for (const mqttClientId of ['a/b', 'a+b', 'a#', '']) {
          assert.throws(
            () => new VrpcClient({ broker: 'mqtt://broker', domain: 'test.vrpc', mqttClientId }),
            /mqttClientId/
          )
        }
      })
    })
  })
  /*******************************
   * agent and class information *
   *******************************/
  describe('agent and class information', () => {
    let client
    const agentSpy = sinon.spy()
    const classSpy = sinon.spy()
    before(async () => {
      client = new VrpcClient({
        broker: 'mqtt://broker',
        domain: 'test.vrpc',
        timeout: 1000
      })
      client.on('agent', agentSpy)
      client.on('class', classSpy)
      await client.connect()
      await new Promise(resolve => setTimeout(resolve, 500))
    })
    after(async () => {
      client.off('agent', agentSpy)
      client.off('class', classSpy)
      await client.end()
    })
    it('should know every retained agent and class once connect() resolves', async () => {
      // Mosquitto delivers a subscription's retained messages before it
      // answers the connection's next SUBSCRIBE, and the inbox is the last
      const fresh = new VrpcClient({
        broker: 'mqtt://broker',
        domain: 'test.vrpc',
        timeout: 1000
      })
      await fresh.connect()
      try {
        const agents = client.getAvailableAgents({ mustBeOnline: false })
        assert.deepStrictEqual(
          fresh.getAvailableAgents({ mustBeOnline: false }).sort(),
          agents.sort()
        )
        for (const agent of agents) {
          const options = { agent, mustBeOnline: false }
          assert.deepStrictEqual(
            fresh.getAvailableClasses(options).sort(),
            client.getAvailableClasses(options).sort()
          )
        }
      } finally {
        await fresh.end()
      }
    })
    it('should have received agent information after connect', async () => {
      assert(agentSpy.calledThrice)
      assert(
        agentSpy.calledWith({
          domain: 'test.vrpc',
          agent: 'agent1',
          status: 'online',
          hostname: 'agent1',
          version: ''
        })
      )
      assert(
        agentSpy.calledWith({
          domain: 'test.vrpc',
          agent: 'agent2',
          status: 'online',
          hostname: 'agent2',
          version: ''
        })
      )
      assert(
        agentSpy.calledWith({
          domain: 'test.vrpc',
          agent: 'agent3',
          status: 'offline',
          hostname: 'agent3',
          version: 3
        })
      )
    })
    it('should have received class information after connect', async () => {
      assert.strictEqual(classSpy.callCount, 6)
      assert(
        classSpy.calledWith({
          domain: 'test.vrpc',
          agent: 'agent1',
          className: 'Foo',
          instances: [],
          memberFunctions: [
            'increment',
            'reset',
            'callback',
            'resolvePromise',
            'rejectPromise',
            'onValue',
            'onCheckCallbackIdentity',
            'circularJson',
            // an EventEmitter publishes subscribing, withdrawing and once,
            // never emit or Node's internals
            'addListener',
            'on',
            'once',
            'removeListener',
            'off',
            'removeAllListeners'
          ],
          // FIXME: Think about hiding the VRPC injected __<function>__ already here
          staticFunctions: [
            'staticIncrement',
            'staticResolvePromise',
            'staticRejectPromise',
            'staticCallback',
            // EventEmitter's own statics are no longer published
            '__createIsolated__',
            '__createShared__',
            '__callAll__',
            '__callMatching__',
            '__delete__'
          ],
          meta: {}
        })
      )
    })
    it('should be possible to unregister the offline agent', async () => {
      const ok = await client.unregisterAgent('agent3')
      assert(ok)
      const agents = Object.keys(client.getSystemInformation())
      assert.strictEqual(agents.length, 2)
      assert(agents.includes('agent1'))
      assert(agents.includes('agent2'))
      const tmpClient = new VrpcClient({
        broker: 'mqtt://broker',
        domain: 'test.vrpc'
      })
      const tmpAgentSpy = sinon.spy()
      tmpClient.on('agent', tmpAgentSpy)
      await tmpClient.connect()
      await new Promise(resolve => setTimeout(resolve, 500))
      assert(tmpAgentSpy.calledTwice)
      tmpClient.off('agent', tmpAgentSpy)
      await tmpClient.end()
    })
    it('should not be possible to unregister an online agent', async () => {
      const ok = await client.unregisterAgent('agent1')
      assert(!ok)
      const agents = Object.keys(client.getSystemInformation())
      assert.strictEqual(agents.length, 2)
    })
    it('should not be possible to unregister a non-existing agent', async () => {
      const ok = await client.unregisterAgent('doesNotExist')
      assert(!ok)
      const agents = Object.keys(client.getSystemInformation())
      assert.strictEqual(agents.length, 2)
    })
  })
  /*******************************
   * proxy creation and deletion *
   *******************************/
  describe('proxy creation and deletion', () => {
    let client
    before(async () => {
      client = new VrpcClient({
        broker: 'mqtt://broker',
        domain: 'test.vrpc',
        timeout: 5000
      })
      await client.connect()
    })
    after(async () => {
      await client.end()
    })
    it('should not create proxy when no agent is specified', async () => {
      await assert.rejects(async () => client.create({ className: 'Foo' }), {
        message: 'Agent must be specified'
      })
    })
    it('should not create proxy when using good class and bad agent', async () => {
      await assert.rejects(
        async () =>
          client.create({
            agent: 'doesNotExist',
            className: 'Foo'
          }),
        {
          // how long it waited, and for what
          message:
            /^Connection to class "Foo" on agent "doesNotExist" and domain "test\.vrpc" timed out \(> 5000 ms\): no agent "doesNotExist" is known in domain "test\.vrpc" \(online: .*agent1.*\)$/
        }
      )
    })
    it('should not create proxy when using bad class and good agent', async () => {
      await assert.rejects(
        async () =>
          client.create({
            agent: 'agent1',
            className: 'DoesNotExist',
            args: []
          }),
        {
          message:
            /^Connection to class "DoesNotExist" on agent "agent1" and domain "test\.vrpc" timed out \(> 5000 ms\): agent "agent1" is online and offers no class "DoesNotExist" \(it offers: .*Foo.*\)$/
        }
      )
    })
    context('when using good options but no instance', () => {
      let proxy1
      let proxy2
      const classSpy = sinon.spy()
      const instanceNewSpy = sinon.spy()
      before(() => {
        client.on('class', classSpy)
        client.on('instanceNew', instanceNewSpy)
      })
      after(() => {
        client.off('class', classSpy)
        client.off('instanceNew', classSpy)
      })
      it('should create an isolated proxy using constructor defaults', async () => {
        proxy1 = await client.create({
          agent: 'agent1',
          className: 'Foo',
          isIsolated: true
        })
        const value = await proxy1.increment()
        assert.strictEqual(value, 1)
      })
      it('should create another isolated proxy using custom arguments', async () => {
        proxy2 = await client.create({
          agent: 'agent1',
          className: 'Foo',
          args: [41],
          isIsolated: true
        })
        const value = await proxy2.increment()
        assert.strictEqual(value, 42)
      })
      it('should not have emitted "class" or "instanceNew" event', () => {
        assert(classSpy.notCalled)
        assert(instanceNewSpy.notCalled)
      })
      it('should not list any available instances', () => {
        const instances = client.getAvailableInstances({
          className: 'Foo',
          agent: 'agent1'
        })
        assert.strictEqual(instances.length, 0)
      })
      // no class info lists them: the client remembers what it created
      it('should delete the isolated instances', async () => {
        const result1 = await client.delete(proxy1.vrpcInstanceId)
        const result2 = await client.delete(proxy2.vrpcInstanceId)
        assert.strictEqual(result1, true)
        assert.strictEqual(result2, true)
      })
    })
    context('when using good options and instance', () => {
      let proxy1
      let proxy2
      const classSpy = sinon.spy()
      const instanceNewSpy = sinon.spy()
      const instanceGoneSpy = sinon.spy()
      before(() => {
        client.on('class', classSpy)
        client.on('instanceNew', instanceNewSpy)
        client.on('instanceGone', instanceGoneSpy)
      })
      after(() => {
        client.off('class', classSpy)
        client.off('instanceNew', instanceNewSpy)
        client.off('instanceGone', instanceGoneSpy)
      })
      it('should create a shared proxy using constructor defaults', async () => {
        proxy1 = await client.create({
          agent: 'agent1',
          className: 'Foo',
          instance: 'instance1'
        })
        const value = await proxy1.increment()
        assert.strictEqual(value, 1)
      })
      it('should create another shared proxy using custom arguments', async () => {
        proxy2 = await client.create({
          agent: 'agent1',
          className: 'Foo',
          instance: 'instance2',
          args: [41]
        })
        const value = await proxy2.increment()
        assert.strictEqual(value, 42)
      })
      it('should have emitted "class" and "instanceNew" event', () => {
        assert(classSpy.calledTwice)
        assert.deepStrictEqual(classSpy.args[0][0], {
          domain: 'test.vrpc',
          agent: 'agent1',
          className: 'Foo',
          instances: ['instance1'],
          memberFunctions: [
            'increment',
            'reset',
            'callback',
            'resolvePromise',
            'rejectPromise',
            'onValue',
            'onCheckCallbackIdentity',
            'circularJson',
            // an EventEmitter publishes subscribing, withdrawing and once,
            // never emit or Node's internals
            'addListener',
            'on',
            'once',
            'removeListener',
            'off',
            'removeAllListeners'
          ],
          // FIXME: Think about hiding the VRPC injected __<function>__ already here
          staticFunctions: [
            'staticIncrement',
            'staticResolvePromise',
            'staticRejectPromise',
            'staticCallback',
            // EventEmitter's own statics are no longer published
            '__createIsolated__',
            '__createShared__',
            '__callAll__',
            '__callMatching__',
            '__delete__'
          ],
          meta: {}
        })
        assert(instanceNewSpy.calledTwice)
        assert.deepStrictEqual(instanceNewSpy.args[1][0], ['instance2'])
        assert.deepStrictEqual(instanceNewSpy.args[1][1], {
          domain: 'test.vrpc',
          agent: 'agent1',
          className: 'Foo'
        })
      })
      it('should list the available instances', () => {
        const instances = client.getAvailableInstances({
          className: 'Foo',
          agent: 'agent1'
        })
        assert.deepStrictEqual(instances, ['instance1', 'instance2'])
      })
      it('should delete the shared instances', async () => {
        const result1 = await client.delete('instance1')
        assert.strictEqual(result1, true)
        assert.strictEqual(classSpy.callCount, 3)
        assert.strictEqual(classSpy.args[2][0].instances.length, 1)
        assert.strictEqual(instanceGoneSpy.callCount, 1)
        const result2 = await client.delete('instance2')
        assert.strictEqual(result2, true)
        assert.strictEqual(classSpy.callCount, 4)
        assert.strictEqual(classSpy.args[3][0].instances.length, 0)
        assert.strictEqual(instanceGoneSpy.callCount, 2)
      })
      it('should contain proper instance-, and client ids', () => {
        assert.strictEqual(proxy1.vrpcClientId, client.getClientId())
        assert.strictEqual(proxy1.vrpcConnectionId, client.getConnectionId())
        assert.strictEqual(proxy1.vrpcInstanceId, 'instance1')
        assert.strictEqual(proxy2.vrpcClientId, client.getClientId())
        assert.strictEqual(proxy2.vrpcInstanceId, 'instance2')
        assert(proxy1.vrpcProxyId !== proxy2.vrpcProxyId)
      })
    })
  })
  /*************************
   * remote function calls *
   *************************/
  describe('remote function calls', () => {
    let client
    before(async () => {
      client = new VrpcClient({
        broker: 'mqtt://broker',
        domain: 'test.vrpc'
      })
      await client.connect()
    })
    after(async () => {
      await client.end()
    })
    context('static context', () => {
      it('should work for synchronous functions without arguments', async () => {
        const value = await client.callStatic({
          agent: 'agent1',
          className: 'Foo',
          functionName: 'staticIncrement'
        })
        assert.strictEqual(value, 1)
      })
      it('should work for synchronous functions with arguments', async () => {
        const value = await client.callStatic({
          agent: 'agent1',
          className: 'Bar',
          functionName: 'staticIncrement',
          args: [41]
        })
        assert.strictEqual(value, 42)
      })
      it('should work for resolving asynchronous functions', async () => {
        const value = await client.callStatic({
          agent: 'agent1',
          className: 'Foo',
          functionName: 'staticResolvePromise',
          args: [100]
        })
        assert.strictEqual(value, 'Foo')
      })
      it('should work for rejecting asynchronous functions', async () => {
        await assert.rejects(
          async () => {
            await client.callStatic({
              agent: 'agent1',
              className: 'Foo',
              functionName: 'staticRejectPromise',
              args: [100]
            })
          },
          { message: '[vrpc agent1-Foo-staticRejectPromise]: Test Error: 100' }
        )
      })
      it('should work for functions with callback arguments', async () => {
        const callbackSpy = sinon.spy()
        await client.callStatic({
          agent: 'agent1',
          className: 'Foo',
          functionName: 'staticCallback',
          args: [callbackSpy, 50]
        })
        await new Promise(resolve => setTimeout(resolve, 100))
        assert(callbackSpy.calledOnce)
        assert.strictEqual(callbackSpy.args[0][0], null)
        assert.strictEqual(callbackSpy.args[0][1], 50)
      })
    })
    context('instance context', () => {
      let agent1Foo1
      let agent1Foo2
      let agent2Foo1
      before(async () => {
        agent1Foo1 = await client.create({
          agent: 'agent1',
          className: 'Foo',
          instance: 'agent1Foo1'
        })
        agent1Foo2 = await client.create({
          agent: 'agent1',
          className: 'Foo',
          instance: 'agent1Foo2',
          args: [1]
        })
        agent2Foo1 = await client.create({
          agent: 'agent2',
          className: 'Foo',
          instance: 'agent2Foo1',
          args: [3]
        })
        await client.create({
          agent: 'agent2',
          className: 'Foo',
          instance: 'agent2Foo2',
          args: [3]
        })
      })
      after(async () => {
        await client.delete('agent1Foo1')
      })
      it('should work for synchronous functions', async () => {
        const valueSpy1 = sinon.spy()
        const valueSpy2 = sinon.spy()
        const retOn = await agent1Foo1.on('value', valueSpy1)
        await agent1Foo1.vrpcOn('onValue', valueSpy2)
        assert.strictEqual(retOn, true)
        let value = await agent1Foo1.increment()
        assert.strictEqual(value, 1)
        assert(valueSpy1.calledWith(1))
        assert(valueSpy2.calledWith(1))
        value = await agent1Foo1.increment()
        assert.strictEqual(value, 2)
        assert(valueSpy1.calledWith(2))
        assert(valueSpy2.calledWith(2))
        const retOff = await agent1Foo1.off('value', valueSpy1)
        assert.strictEqual(retOff, true)
        await agent1Foo1.vrpcOff('onValue')
        value = await agent1Foo1.increment()
        assert.strictEqual(value, 3)
        assert(valueSpy1.callCount, 2)
        assert(valueSpy2.callCount, 2)
      })
      it('resolves an off() for a listener it never registered without sending it', async () => {
        // the subscription may have been dropped when the instance's agent
        // went away, or the listener was never registered: nothing of ours
        // to remove, so nothing travels - the agent would only have been
        // handed a null listener
        const stranger = sinon.spy()
        const publishSpy = sinon.spy(client, '_mqttPublish')
        try {
          const ret = await agent1Foo1.off('value', stranger)
          assert.strictEqual(ret, true)
          assert(
            !publishSpy.getCalls().some(c => String(c.args[0]).endsWith('/off')),
            'an off travelled to the agent'
          )
        } finally {
          publishSpy.restore()
        }
      })
      it('should work when an EventEmitter is used to receive callbacks', async () => {
        const fooSpy = sinon.spy()
        const booSpy = sinon.spy()
        const emitter = new EventEmitter()
        const otherEmitter = new EventEmitter()
        emitter.on('foo', fooSpy)
        emitter.on('boo', booSpy)
        await agent1Foo1.onCheckCallbackIdentity({ emitter, event: 'foo' })
        await new Promise(resolve => setTimeout(resolve, 100))
        assert.strictEqual(fooSpy.callCount, 1)
        assert(fooSpy.calledWith('new'))

        // one registration per function and arguments (protocol 4): other
        // contracts join it, the class is not called again - it greets
        // only the subscriber present at its one call
        await agent1Foo1.onCheckCallbackIdentity({
          emitter: otherEmitter,
          event: 'foo'
        })
        await agent1Foo1.onCheckCallbackIdentity({ emitter, event: 'boo' })
        await new Promise(resolve => setTimeout(resolve, 100))
        assert.strictEqual(fooSpy.callCount, 1)
        assert.strictEqual(booSpy.callCount, 0)

        // same emitter, same event: the same subscription, nothing new
        await agent1Foo1.onCheckCallbackIdentity({ emitter, event: 'foo' })
        await new Promise(resolve => setTimeout(resolve, 100))
        assert.strictEqual(fooSpy.callCount, 1)
        assert(!fooSpy.calledWith('existing'))
      })

      it('should work for asynchronous functions', async () => {
        const value = await agent1Foo1.resolvePromise(100)
        assert.strictEqual(value, 3)
      })
      it('should properly catch errors with message and cause', async () => {
        await assert.rejects(
          async () => {
            await agent1Foo1.rejectPromise(100)
          },
          err =>
            err.message ===
              '[vrpc agent1-agent1Foo1-rejectPromise]: Test Error: 3' &&
            err.cause === 'we need to test everything'
        )
      })
      it('should work for functions with callback arguments', async () => {
        const callbackSpy = sinon.spy()
        await agent1Foo1.callback(callbackSpy, 50)
        await new Promise(resolve => setTimeout(resolve, 100))
        assert(callbackSpy.calledOnce)
        assert.strictEqual(callbackSpy.args[0][0], null)
        assert.strictEqual(callbackSpy.args[0][1], 3)
      })
      it('should withstand circular JSON structures as return value', async () => {
        const value = await agent1Foo1.circularJson()
        assert.deepStrictEqual(value, {
          circularRef: '[Circular ~.r]',
          list: ['[Circular ~.r]', '[Circular ~.r]']
        })
      })
      it('should allow batch-calling synchronous functions on a single agent', async () => {
        const value = await client.callAll({
          agent: 'agent1',
          className: 'Foo',
          functionName: 'increment'
        })
        assert.deepStrictEqual(
          value.map(({ val }) => val),
          [4, 2]
        )
        // an instance that succeeded answers no err
        assert.deepStrictEqual(
          value.map(({ err }) => err),
          [undefined, undefined]
        )
        const ids = value.map(({ id }) => id)
        assert(ids.includes('agent1Foo1'))
        assert(ids.includes('agent1Foo2'))
      })
      it('should allow batch-calling asynchronous functions on a single agent', async () => {
        const value = await client.callAll({
          agent: 'agent2',
          className: 'Foo',
          functionName: 'resolvePromise'
        })
        assert.deepStrictEqual(
          value.map(({ val }) => val),
          [3, 3]
        )
        // an instance that succeeded answers no err
        assert.deepStrictEqual(
          value.map(({ err }) => err),
          [undefined, undefined]
        )
        const ids = value.map(({ id }) => id)
        assert(ids.includes('agent2Foo1'))
        assert(ids.includes('agent2Foo2'))
      })
      it('should allow batch-calling synchronous functions across agents', async () => {
        const value = await client.callAll({
          className: 'Foo',
          functionName: 'increment'
        })
        // an instance that succeeded answers no err
        assert.deepStrictEqual(
          value.map(({ err }) => err),
          [undefined, undefined, undefined, undefined]
        )
        const ids = value.map(({ id }) => id)
        assert(ids.includes('agent1Foo1'))
        assert(ids.includes('agent1Foo2'))
        assert(ids.includes('agent2Foo1'))
        assert(ids.includes('agent2Foo2'))
        value.forEach(({ id, val }) => {
          switch (id) {
            case 'agent1Foo1':
              assert(val, 5)
              break
            case 'agent1Foo2':
              assert(val, 3)
              break
            case 'agent2Foo1':
              assert(val, 4)
              break
            case 'agent2Foo2':
              assert(val, 4)
              break
          }
        })
      })
      it('should allow batch-calling asynchronous functions across agents', async () => {
        const value = await client.callAll({
          agent: '*',
          className: 'Foo',
          functionName: 'resolvePromise'
        })
        // an instance that succeeded answers no err
        assert.deepStrictEqual(
          value.map(({ err }) => err),
          [undefined, undefined, undefined, undefined]
        )
        const ids = value.map(({ id }) => id)
        assert(ids.includes('agent1Foo1'))
        assert(ids.includes('agent1Foo2'))
        assert(ids.includes('agent2Foo1'))
        assert(ids.includes('agent2Foo2'))
        value.forEach(({ id, val }) => {
          switch (id) {
            case 'agent1Foo1':
              assert(val, 5)
              break
            case 'agent1Foo2':
              assert(val, 3)
              break
            case 'agent2Foo1':
              assert(val, 4)
              break
            case 'agent2Foo2':
              assert(val, 4)
              break
          }
        })
      })
      it('should allow batch event-registration on a single agent', async () => {
        const callbackSpy = sinon.spy()
        await client.callAll({
          agent: 'agent1',
          className: 'Foo',
          functionName: 'on',
          args: ['value', callbackSpy]
        })
        await agent1Foo1.increment()
        await new Promise(resolve => setTimeout(resolve, 100))
        assert(callbackSpy.calledOnce)
        assert.strictEqual(callbackSpy.args[0][0], 'agent1Foo1')
        assert.strictEqual(callbackSpy.args[0][1], 6)
        await agent1Foo2.increment()
        await new Promise(resolve => setTimeout(resolve, 100))
        assert(callbackSpy.calledTwice)
        assert.strictEqual(callbackSpy.args[1][0], 'agent1Foo2')
        assert.strictEqual(callbackSpy.args[1][1], 4)
      })
      it('should allow batch event-registration across agents', async () => {
        const callbackSpy = sinon.spy()
        const ret = await client.callAll({
          agent: '*',
          className: 'Foo',
          functionName: 'on',
          args: ['value', callbackSpy]
        })
        // both instances of agent1 were subscribed previously and are correctly
        // skipped here
        assert.deepStrictEqual(
          ret.map(({ val }) => val),
          [true, true, true, true]
        )
        await agent1Foo1.increment()
        await new Promise(resolve => setTimeout(resolve, 100))
        assert(callbackSpy.calledOnce)
        assert.strictEqual(callbackSpy.args[0][0], 'agent1Foo1')
        assert.strictEqual(callbackSpy.args[0][1], 7)
        await agent2Foo1.increment()
        await new Promise(resolve => setTimeout(resolve, 100))
        assert(callbackSpy.calledTwice)
        assert.strictEqual(callbackSpy.args[1][0], 'agent2Foo1')
        assert.strictEqual(callbackSpy.args[1][1], 5)
      })
    })
  })
  /******************************
   * broker reconnect resilience
   ******************************/
  describe('broker reconnect resilience', () => {
    let client
    const docker = new Dockerode()
    before(async () => {
      client = new VrpcClient({
        broker: 'mqtt://broker',
        domain: 'test.vrpc',
        bestEffort: true,
        timeout: 3000
      })
      await client.connect()
    })
    after(async () => {
      await client.end()
    })
    context('after switching broker off', () => {
      before(async () => {
        const container = await docker.getContainer('broker')
        await container.stop()
      })
      it('should timeout on static function calls', async () => {
        await assert.rejects(
          async () =>
            client.callStatic({
              agent: 'agent1',
              className: 'Foo',
              functionName: 'staticIncrement'
            }),
          {
            message: 'Client is not connected'
          }
        )
      })
    })
    context('after switching broker on again', () => {
      before(async () => {
        const container = await docker.getContainer('broker')
        await container.start()
        await new Promise(resolve => setTimeout(resolve, 5000))
      })
      it('should work for static function calls', async () => {
        const value = await client.callStatic({
          agent: 'agent1',
          className: 'Foo',
          functionName: 'staticIncrement'
        })
        assert.strictEqual(value, 1)
      })
    })
  })
  /******************
   * event handling *
   ******************/
  describe('event handling', () => {
    let client1
    let client2
    before(async () => {
      client1 = new VrpcClient({
        broker: 'mqtt://broker',
        domain: 'test.vrpc',
        identity: 'Should not harm'
      })
      await client1.connect()
      client2 = new VrpcClient({
        broker: 'mqtt://broker',
        domain: 'test.vrpc',
        identity: 'Should not harm'
      })
      await client2.connect()
    })
    after(async () => {
      await client1.end()
      await client2.end()
    })
    context('single proxy to single instance', () => {
      let bar
      before(async () => {
        bar = await client1.create({
          agent: 'agent1',
          className: 'Bar',
          instance: 'bar'
        })
      })
      after(async () => {
        await client1.delete('bar')
      })
      it('should properly implement "once"', async () => {
        const valueSpy = sinon.spy()
        await bar.once('value', valueSpy)
        await bar.increment()
        assert(valueSpy.calledOnce)
        await bar.increment()
        assert(valueSpy.calledOnce)
      })
      it('should properly implement "on/off"', async () => {
        const valueSpy = sinon.spy()
        await bar.on('value', valueSpy)
        await bar.increment()
        assert(valueSpy.calledOnce)
        await bar.increment()
        assert(valueSpy.calledTwice)
        await bar.off('value', valueSpy)
        await bar.increment()
        assert(valueSpy.calledTwice)
        await bar.on('value', valueSpy)
        await bar.increment()
        assert(valueSpy.calledThrice)
      })
      it('should properly handle multiple "on/off"', async () => {
        // a subscription is a set member (protocol 4): declaring it again changes
        // nothing, withdrawing it once ends it
        const valueSpy = sinon.spy()
        await bar.on('value', valueSpy)
        await bar.on('value', valueSpy)
        await bar.increment()
        assert.strictEqual(valueSpy.callCount, 1)
        await bar.increment()
        assert.strictEqual(valueSpy.callCount, 2)
        await bar.off('value', valueSpy)
        await bar.increment()
        assert.strictEqual(valueSpy.callCount, 2)
        await bar.off('value', valueSpy)
        await bar.increment()
        assert.strictEqual(valueSpy.callCount, 2)
      })
      it('should properly handle "removeAllListeners"', async () => {
        const valueSpy = sinon.spy()
        await bar.on('value', valueSpy)
        await bar.on('value', valueSpy)
        await bar.increment()
        // one subscription however often declared (protocol 4)
        assert.strictEqual(valueSpy.callCount, 1)
        await bar.removeAllListeners('value')
        await bar.increment()
        assert.strictEqual(valueSpy.callCount, 1)
      })
    })
    context('multi proxy to single instance', () => {
      let bar1
      let bar2
      before(async () => {
        bar1 = await client1.create({
          agent: 'agent1',
          className: 'Bar',
          instance: 'bar'
        })
        bar2 = await client1.create({
          agent: 'agent1',
          className: 'Bar',
          instance: 'bar'
        })
      })
      after(async () => {
        await client1.delete('bar')
      })
      it('should properly implement "on/off"', async () => {
        const valueSpy1 = sinon.spy()
        const valueSpy2 = sinon.spy()
        await bar1.on('value', valueSpy1)
        await bar2.on('value', valueSpy2)
        await bar1.increment()
        assert(valueSpy1.calledOnce)
        assert(valueSpy2.calledOnce)
        await bar2.increment()
        assert(valueSpy1.calledTwice)
        assert(valueSpy2.calledTwice)
        await bar1.off('value', valueSpy1)
        await bar1.increment()
        assert(valueSpy1.calledTwice)
        assert(valueSpy2.calledThrice)
        await bar2.off('value', valueSpy2)
        await bar2.increment()
        assert(valueSpy1.calledTwice)
        assert(valueSpy2.calledThrice)
        await bar1.on('value', valueSpy1)
        await bar1.increment()
        assert(valueSpy1.calledThrice)
        assert(valueSpy2.calledThrice)
      })
    })
  })
  /*****************
   * proxy caching *
   *****************/

  describe('proxy caching', () => {
    let client
    before(async () => {
      client = new VrpcClient({
        broker: 'mqtt://broker',
        domain: 'test.vrpc'
      })
      await client.connect()
    })
    after(async () => {
      await client.end()
    })
    context('cached context', () => {
      let cachedProxy
      before(async () => {
        cachedProxy = await client.create({
          agent: 'agent1',
          className: 'Foo',
          instance: 'cachedFoo',
          cacheProxy: true
        })
      })
      it('should return the same object when calling getInstance()', async () => {
        const proxy = await client.getInstance('cachedFoo')
        assert(Object.is(cachedProxy, proxy))
      })
      it('should have cleared cache after deletion', async () => {
        await client.delete('cachedFoo')
        assert.rejects(async () =>
          client.getInstance('cachedFoo', { noWait: true })
        )
      })
    })
    context('uncached context', () => {
      let uncachedProxy
      before(async () => {
        uncachedProxy = await client.create({
          agent: 'agent1',
          className: 'Foo',
          instance: 'uncachedFoo'
        })
      })
      after(async () => {
        await client.delete('uncachedFoo')
      })
      it('should return a different object when calling getInstance()', async () => {
        const proxy = await client.getInstance('uncachedFoo')
        assert(!Object.is(uncachedProxy, proxy))
      })
    })
  })

  context('A VrpcClient instance dealing with failed subscribe calls', () => {
    const mockSubscribeFunction = (topic, options, callback) => {
      const topicArray = Array.isArray(topic) ? topic : [topic]
      const resultArray = topicArray.map(x => {
        return {
          topic: x,
          qos: options.outputQos === undefined ? options.qos : options.outputQos
        }
      })
      callback(null, resultArray)
    }

    const vrpcClient = new VrpcClient({
      domain: 'test.vrpc',
      agent: 'js',
      token: 'notreallyneeded',
      bestEffort: false
    })

    // Install a mock mqtt client object
    vrpcClient._client = {
      subscribe: mockSubscribeFunction
    }
    // a refusal now arms a retry timer: none may leak into the next test
    afterEach(() => vrpcClient._subscribeRetrier.cancel())
    it('should correctly report error on subscribe with qos=128', () => {
      const errorSpy = sinon.spy()
      vrpcClient.on('error', errorSpy)

      vrpcClient._mqttSubscribe('foo')
      assert(errorSpy.notCalled) // all fine

      vrpcClient._mqttSubscribe(['foo', 'bar'])
      assert(errorSpy.notCalled) // all fine

      // now mock a failed subscription
      vrpcClient._mqttSubscribe('foo', { outputQos: 128 })
      assert.strictEqual(errorSpy.args[0][0].code, 'SUBSCRIBE_FAILED')
      assert.strictEqual(
        errorSpy.args[0][0].message,
        'Could not subscribe all 1 topic(s) but got error qos=128 on following 1 topic(s): foo'
      )

      vrpcClient.off('error', errorSpy)
    })
    it('should retry a refused subscription until the broker grants it', async () => {
      const clock = sinon.useFakeTimers()
      const errorSpy = sinon.spy()
      vrpcClient.on('error', errorSpy)
      let refusals = 2
      const subscribeSpy = sinon.spy((topic, options, callback) => {
        const topicArray = Array.isArray(topic) ? topic : [topic]
        const qos = refusals > 0 ? 128 : options.qos
        refusals -= 1
        callback(null, topicArray.map(x => ({ topic: x, qos })))
      })
      vrpcClient._client = { subscribe: subscribeSpy }
      try {
        await vrpcClient._mqttSubscribe('baz')
        assert.strictEqual(errorSpy.callCount, 1)
        assert.deepEqual(vrpcClient._subscribeRetrier.pending, ['baz'])
        await clock.tickAsync(1000)
        assert.strictEqual(subscribeSpy.callCount, 2) // refused again
        await clock.tickAsync(2000)
        assert.strictEqual(subscribeSpy.callCount, 3) // granted
        assert.strictEqual(errorSpy.callCount, 2)
        assert.deepEqual(vrpcClient._subscribeRetrier.pending, [])
        await clock.tickAsync(60000)
        assert.strictEqual(subscribeSpy.callCount, 3)
      } finally {
        vrpcClient.off('error', errorSpy)
        vrpcClient._client = { subscribe: mockSubscribeFunction }
        vrpcClient._subscribeRetrier.cancel()
        clock.restore()
      }
    })
    it('should correctly report error on subscribe where qos=0 is returned', () => {
      const errorSpy = sinon.spy()
      vrpcClient.on('error', errorSpy)

      // and now mock a subscription with reduced qos
      vrpcClient._mqttSubscribe('foo', { outputQos: 0 })
      assert.strictEqual(errorSpy.args[0][0].code, 'SUBSCRIBE_REDUCED_QOS')
      assert.strictEqual(
        errorSpy.args[0][0].message,
        'Could not subscribe all 1 topic(s) at desired qos=1 but got reduced qos on following 1 topic(s): [{"topic":"foo","qos":0}]'
      )

      vrpcClient.off('error', errorSpy)
    })
    it('should correctly not report error on subscribe with qos=0 if bestEffort=true', () => {
      const bestEffortClient = new VrpcClient({
        domain: 'test.vrpc',
        agent: 'js',
        token: 'notreallyneeded',
        bestEffort: true // now with "true" here
      })
      // Install a mock mqtt client object
      bestEffortClient._client = {
        subscribe: mockSubscribeFunction
      }
      const errorSpy = sinon.spy()
      bestEffortClient.on('error', errorSpy)

      // and now mock a subscription with qos=0 but this is also intended
      bestEffortClient._mqttSubscribe('foo', { outputQos: 0 })
      assert(errorSpy.notCalled) // all fine
    })
  })
  /**********************************
   * connections sharing an identity *
   **********************************/
  describe('connections sharing an identity', () => {
    // Two browser tabs of one user against a real remote agent: two
    // connections, one identity. The agent must keep the survivor's event
    // listeners when the other connection ends.
    const options = {
      broker: 'mqtt://broker',
      domain: 'test.vrpc',
      identity: 'app1:erwin'
    }
    const valueSpyA = sinon.spy()
    const valueSpyB = sinon.spy()
    let tabA
    let tabB
    let fooA
    let fooB
    before(async () => {
      tabA = new VrpcClient(options)
      tabB = new VrpcClient(options)
      await tabA.connect()
      await tabB.connect()
      fooA = await tabA.create({
        agent: 'agent1',
        className: 'Foo',
        instance: 'sharedIdentityFoo'
      })
      fooB = await tabB.create({
        agent: 'agent1',
        className: 'Foo',
        instance: 'sharedIdentityFoo'
      })
      await fooA.on('value', valueSpyA)
      await fooB.on('value', valueSpyB)
    })
    after(async () => {
      await tabB.delete('sharedIdentityFoo')
      await tabB.end()
    })
    it('should deliver events to both connections', async () => {
      await fooA.increment()
      await new Promise(resolve => setTimeout(resolve, 200))
      assert(valueSpyA.calledWith(1))
      assert(valueSpyB.calledWith(1))
    })
    it('should keep the surviving connection subscribed after the other ended', async () => {
      await tabA.end()
      await new Promise(resolve => setTimeout(resolve, 500))
      await fooB.increment()
      await new Promise(resolve => setTimeout(resolve, 200))
      assert(valueSpyB.calledWith(2))
      assert.strictEqual(valueSpyA.callCount, 1)
    })
  })
  /*******************************************
   * instances sharing an id across agents   *
   *******************************************/
  describe('instances sharing an id across agents', () => {
    // A builder backend and a deployed app backend host executors under
    // the same instance ids. Losing the instance on ONE agent must not
    // drop the client's event subscriptions on the other agent's twin.
    const valueSpy = sinon.spy()
    let client
    let agent1Twin
    before(async () => {
      client = new VrpcClient({ broker: 'mqtt://broker', domain: 'test.vrpc' })
      await client.connect()
      agent1Twin = await client.create({
        agent: 'agent1',
        className: 'Foo',
        instance: 'twinFoo'
      })
      await client.create({
        agent: 'agent2',
        className: 'Foo',
        instance: 'twinFoo'
      })
      await agent1Twin.on('value', valueSpy)
    })
    after(async () => {
      await client.delete('twinFoo', { agent: 'agent1', className: 'Foo' })
      await client.end()
    })
    it('should deliver events before the twin is lost', async () => {
      await agent1Twin.increment()
      await new Promise(resolve => setTimeout(resolve, 200))
      assert(valueSpy.calledWith(1))
    })
    it("should resolve an explicit agent to that agent's twin", async () => {
      const agent2Twin = await client.getInstance('twinFoo', {
        agent: 'agent2',
        className: 'Foo'
      })
      // agent1's counter is at 1 (previous case), agent2's starts fresh
      assert.strictEqual(await agent2Twin.increment(), 1)
      assert.strictEqual(await agent2Twin.increment(), 2)
    })
    it("should prefer the client's default agent when none is given", async () => {
      const agent2Client = new VrpcClient({
        broker: 'mqtt://broker',
        domain: 'test.vrpc',
        agent: 'agent2'
      })
      await agent2Client.connect()
      await new Promise(resolve => setTimeout(resolve, 500))
      const twin = await agent2Client.getInstance('twinFoo')
      // agent2's counter is at 2, agent1's at 1
      assert.strictEqual(await twin.increment(), 3)
      await agent2Client.end()
    })
    it("should not serve a cached proxy of another agent's twin", async () => {
      await client.create({
        agent: 'agent1',
        className: 'Foo',
        instance: 'twinFoo',
        cacheProxy: true
      })
      const viaAgent2 = await client.getInstance('twinFoo', {
        agent: 'agent2',
        className: 'Foo'
      })
      // agent2's counter is at 3, agent1's at 1
      assert.strictEqual(await viaAgent2.increment(), 4)
    })
    it('should keep the subscription when the twin on the other agent goes', async () => {
      const gone = new Promise(resolve => client.once('instanceGone', resolve))
      await client.delete('twinFoo', { agent: 'agent2', className: 'Foo' })
      await gone
      await new Promise(resolve => setTimeout(resolve, 200))
      // only the increment below may reach the spy from here on
      valueSpy.resetHistory()
      const value = await agent1Twin.increment()
      await new Promise(resolve => setTimeout(resolve, 200))
      assert(valueSpy.calledOnceWith(value))
    })
  })
})
