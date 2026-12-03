'use strict'
const { expect } = require('chai')
const VrpcNative = require('../../vrpc/VrpcNative')

/* global describe, it, beforeEach */

// VrpcNative calls a C++ addon in the same process. A function argument
// travels as an id; the addon later calls back with that id, and the
// callback waiting under it runs, once. Every such callback waits under an
// id of its own, whichever way the call was made: a static function of a
// proxy class, of a second proxy class of the same class, or callStatic.
//
// The addon here is a stand-in that speaks the native adapter's interface
// (tests/native runs the real one, built from C++).

// an addon serving one class, Clock, whose static function later(callback)
// keeps the callback's id until the test calls back
function fakeAddon () {
  const addon = {
    pending: [],
    onCallback (handler) {
      addon.callBack = (i, ...a) => handler(JSON.stringify({ i, a }))
    },
    getClasses: () => JSON.stringify(['Clock']),
    getMemberFunctions: () => JSON.stringify([]),
    getStaticFunctions: () => JSON.stringify(['later-function']),
    call (data) {
      const { c, f, a } = JSON.parse(data)
      if (c === 'Clock' && f === 'later') addon.pending.push(a[0])
      return JSON.stringify({ r: null })
    }
  }
  return addon
}

describe('VrpcNative callbacks', () => {
  let addon
  let native

  beforeEach(() => {
    addon = fakeAddon()
    native = new VrpcNative(addon)
  })

  it('hands a callback to a static function through callStatic', () => {
    const got = []
    native.callStatic('Clock', 'later', value => got.push(value))
    expect(addon.pending).to.have.length(1)
    addon.callBack(addon.pending[0], 7)
    expect(got).to.deep.equal([7])
  })

  it('gives every waiting callback an id of its own, however the call was made', () => {
    const got = []
    native.getClass('Clock').later(value => got.push(['first class', value]))
    native.getClass('Clock').later(value => got.push(['second class', value]))
    native.callStatic('Clock', 'later', value => got.push(['callStatic', value]))
    expect(new Set(addon.pending).size).to.equal(3)
    // each answer reaches its own callback, and only that one
    addon.callBack(addon.pending[1], 2)
    expect(got).to.deep.equal([['second class', 2]])
    addon.callBack(addon.pending[2], 3)
    addon.callBack(addon.pending[0], 1)
    expect(got).to.deep.equal([
      ['second class', 2],
      ['callStatic', 3],
      ['first class', 1]
    ])
  })
})
