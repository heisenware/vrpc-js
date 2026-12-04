'use strict'

const { expect } = require('chai')
const Adapter = require('../../vrpc/VrpcAdapter')

/* global describe, it, after */

// A relative `jsdocPath`, and a class registered by a relative path, are
// meant from the file that registers. An ES module's stack frames name that
// file as a URL (file:///app/agent.mjs), and the path was put together with
// it as it stood: looked for under `<working directory>/file:/app/...`, the
// file was never found. Whoever wrote `import` instead of `require` - every
// TypeScript project of type "module" - could only register with absolute
// paths.

describe('registering from an ES module', () => {
  let esm

  const load = async () => {
    esm = esm || (await import('./fixtures/esm/register.mjs'))
    return esm
  }

  after(() => {
    for (const name of ['Sluice', 'Weir', 'Lock', 'SluiceGate']) {
      Adapter._functionRegistry.delete(name)
    }
    Adapter._instances.delete('sluice-gate-1')
  })

  it('reads a relative jsdocPath from the module that registers', async () => {
    (await load()).withJsdocPath()
    expect(Adapter._getMemberFunctionsArray('Sluice')).to.deep.equal(['open'])
    const meta = Adapter._getMetaData('Sluice')
    expect(meta.open.description).to.equal('Opens the sluice')
    expect(meta.open.params[0]).to.include({ name: 'percent', type: 'number' })
  })

  it('registers a class by a path relative to the module', async () => {
    (await load()).byPath()
    expect(Adapter._getMemberFunctionsArray('Weir')).to.deep.equal(['level'])
    expect(Adapter._getMetaData('Weir').level.description).to.equal(
      'The water level above the weir'
    )
  })

  it('reads a relative jsdocPath for an instance it registers', async () => {
    (await load()).instanceWithJsdocPath()
    expect(Adapter._getMemberFunctionsArray('SluiceGate')).to.deep.equal(['open'])
  })

  it('takes the class an ES module exports by default, where Node can require one', async function () {
    // Node 22 and later; before, require() of an ES module is Node's own error
    if (!process.features || !process.features.require_module) this.skip()
    ;(await load()).esModuleByPath()
    expect(Adapter._getMemberFunctionsArray('Lock')).to.deep.equal(['fill'])
    expect(Adapter._getMetaData('Lock').fill.description).to.equal('Fills the lock chamber')
  })
})
