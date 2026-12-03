'use strict'

const { expect } = require('chai')
const Adapter = require('../../vrpc/VrpcAdapter')
const BrowserAdapter = require('../../vrpc/VrpcBrowserAdapter')
const { Dial } = require('./fixtures/TestDeprecated')

/* global describe, it, afterEach */

// A function on its way out says so in the class info, with what to use
// instead: JSDoc's @deprecated, or `meta` at registration for code that
// cannot carry it (protocol, section 16.3). A builder can then stop
// offering it, and a caller still reaches it.

describe('functions that are deprecated', () => {
  afterEach(() => {
    Adapter._functionRegistry.delete('Dial')
    BrowserAdapter._functionRegistry.delete('Dial')
  })

  it('carry the text of their @deprecated tag, on one line', () => {
    Adapter.register(Dial, { jsdocPath: './fixtures/TestDeprecated.js' })
    const meta = Adapter._getMetaData('Dial')
    expect(meta.readValue.deprecated).to.equal('Use read instead, it answers the same.')
    expect(meta.channels.deprecated).to.equal('Use forChannel per channel')
    // the rest of the documentation stays
    expect(meta.readValue.description).to.equal('The latest reading, as it was named before')
  })

  it('carry true for a bare tag', () => {
    Adapter.register(Dial, { jsdocPath: './fixtures/TestDeprecated.js' })
    expect(Adapter._getMetaData('Dial').legacy.deprecated).to.equal(true)
  })

  it('include a constructor, as the class info names it', () => {
    Adapter.register(Dial, { jsdocPath: './fixtures/TestDeprecated.js' })
    expect(Adapter._getMetaData('Dial').__createShared__.deprecated).to.equal(
      'Ask Dial.forChannel for one instead'
    )
  })

  it('leave every other function without the field', () => {
    Adapter.register(Dial, { jsdocPath: './fixtures/TestDeprecated.js' })
    const meta = Adapter._getMetaData('Dial')
    expect(meta.read).to.not.have.property('deprecated')
    expect(meta.forChannel).to.not.have.property('deprecated')
  })

  it('stay callable', () => {
    Adapter.register(Dial, { jsdocPath: './fixtures/TestDeprecated.js' })
    expect(Adapter._getMemberFunctionsArray('Dial')).to.include('readValue')
    expect(Adapter._getStaticFunctionsArray('Dial')).to.include('channels')
  })

  it('are declared at registration for code without documentation', () => {
    Adapter.register(Dial, { meta: { read: { deprecated: 'Use readAll' } } })
    expect(Adapter._getMetaData('Dial').read).to.deep.equal({ deprecated: 'Use readAll' })
  })

  it('are declared in the browser', () => {
    BrowserAdapter.registerClass(Dial, { meta: { legacy: { deprecated: true } } })
    expect(BrowserAdapter._getMetaData('Dial').legacy).to.deep.equal({ deprecated: true })
  })
})
