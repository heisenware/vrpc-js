'use strict'
const { expect } = require('chai')
const VrpcAdapter = require('../../vrpc/VrpcAdapter')
const VrpcBrowserAdapter = require('../../vrpc/VrpcBrowserAdapter')

/* global describe, it, before, after, afterEach */

// A request names its context by one level of its topic: the class level
// for a static function, the instance level for a member function. Where a
// name is a class and an instance at once, the class takes every request
// meant for the instance: one on `<agent>/Lamp/Switch/<function>` would
// call a static function of class Switch, though the broker authorized
// requests to class Lamp (SEC-1). So a name is a class's or an instance's,
// never both (TOP-4).

const CLIENT = 'test.names/client-1/secret'

class Lamp {
  on () {
    return 'lit'
  }
}

class Switch {
  static flip () {
    return 'flipped'
  }
}

const ADAPTERS = [
  ['VrpcAdapter', VrpcAdapter, Klass => VrpcAdapter.register(Klass)],
  [
    'VrpcBrowserAdapter',
    VrpcBrowserAdapter,
    Klass => VrpcBrowserAdapter.registerClass(Klass)
  ]
]

for (const [adapterName, Adapter, register] of ADAPTERS) {
  describe(`a name is a class's or an instance's, never both, on ${adapterName}`, () => {
    before(() => {
      register(Lamp)
      register(Switch)
    })

    const leave = names => {
      for (const name of names) Adapter._instances.delete(name)
    }

    afterEach(() => leave(['Switch', 'Lamp', 'Dimmer', 'switch', 'lamp-1']))

    // the adapters are process-wide singletons: leave them as found
    after(() => {
      for (const name of ['Lamp', 'Switch', 'Dimmer']) {
        Adapter._functionRegistry.delete(name)
      }
    })

    const request = json => {
      const call = { s: CLIENT, ...json }
      Adapter._call(call)
      return call
    }

    for (const create of ['__createShared__', '__createIsolated__']) {
      it(`refuses a remote create (${create}) under the name of a class`, () => {
        const { e, r } = request({ c: 'Lamp', f: create, a: ['Switch'] })
        expect(r).to.equal(undefined)
        expect(e.message).to.equal('Invalid instance name: "Switch" is the name of a class')
        expect(Adapter._instances.has('Switch')).to.equal(false)
        // its own class's name, too
        expect(request({ c: 'Lamp', f: create, a: ['Lamp'] }).e.message).to.match(/is the name of a class$/)
      })
    }

    it('refuses a create in the agent\'s own process under the name of a class', () => {
      expect(() => Adapter.create({ className: 'Lamp', instance: 'Switch' })).to.throw(
        'Invalid instance name: "Switch" is the name of a class'
      )
      expect(Adapter._instances.has('Switch')).to.equal(false)
    })

    it('refuses to register an instance under the name of a class', () => {
      expect(() =>
        Adapter.registerInstance(new Lamp(), { className: 'Lamp', instance: 'Switch' })
      ).to.throw('Invalid instance name: "Switch" is the name of a class')
      // a class the registration would make, named like the instance
      expect(() =>
        Adapter.registerInstance(new Lamp(), { className: 'Dimmer', instance: 'Dimmer' })
      ).to.throw('Invalid instance name: "Dimmer" is the name of a class')
      expect(Adapter._functionRegistry.has('Dimmer')).to.equal(false)
      expect(Adapter._instances.has('Switch')).to.equal(false)
    })

    it('refuses a class under the name of an instance', () => {
      Adapter.create({ className: 'Lamp', instance: 'Dimmer' })
      class Dimmer {}
      expect(() => register(Dimmer)).to.throw(
        'Cannot register class "Dimmer": an instance has that name'
      )
      expect(() =>
        Adapter.registerInstance(new Lamp(), { className: 'Dimmer', instance: 'lamp-1' })
      ).to.throw('Cannot register class "Dimmer": an instance has that name')
      expect(Adapter._functionRegistry.has('Dimmer')).to.equal(false)
    })

    it('tells names apart by case, as topics do', () => {
      const { e, r } = request({ c: 'Lamp', f: '__createShared__', a: ['switch'] })
      expect(e).to.equal(undefined)
      expect(r).to.equal('switch')
      // the instance answers its own calls, the class its own
      expect(request({ c: 'switch', f: 'on', a: [] }).r).to.equal('lit')
      expect(request({ c: 'Switch', f: 'flip', a: [] }).r).to.equal('flipped')
    })
  })
}
