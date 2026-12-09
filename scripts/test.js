'use strict'

// Runs the test suites side by side.
//
// Most of what a full test run takes is waiting: for timers, for brokers,
// for containers. Suites that share nothing - no broker, no compose
// project, no port - run at once here, each in a lane. The steps of a lane
// run one after another, and a lane stops at its first failing step; the
// other lanes run on, so one run shows every failure.
//
//   npm test                    every lane
//   npm test -- reconnect unit  these lanes only
//   npm test -- --verbose       every step's output, not a failing one's alone
//   npm run test:serial         the suites one after another
//
// Exits with 1 when a step failed.

const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')

const root = path.resolve(__dirname, '..')
const { scripts } = require(path.join(root, 'package.json'))

// The reconnect suite is half of a serial run, and half of it is one spec
// that waits out real backoff timers: that spec gets a lane of its own.
// Both lanes run their files as `test:reconnect` does, flags and all.
const PACING = 'reconnect.spec.js'
const RECONNECT_GLOB = 'tests/reconnect/*.spec.js'

function reconnect (name, chosen) {
  const script = scripts['test:reconnect']
  if (!script || !script.includes(RECONNECT_GLOB)) {
    throw new Error(
      `scripts/test.js splits test:reconnect by its files and expects "${RECONNECT_GLOB}" in it`
    )
  }
  const files = fs
    .readdirSync(path.join(root, 'tests/reconnect'))
    .filter(file => file.endsWith('.spec.js') && chosen(file))
    .sort()
    .map(file => `tests/reconnect/${file}`)
  return { name, command: script.replace(RECONNECT_GLOB, files.join(' ')) }
}

const npm = name => ({ name, command: `npm run ${name}` })

const LANES = [
  {
    name: 'unit',
    steps: [npm('test:types'), npm('test:adapter'), npm('test:examples')]
  },
  { name: 'subscriptions', steps: [npm('test:subscriptions')] },
  {
    name: 'reconnect-pacing',
    steps: [reconnect('test:reconnect (pacing)', file => file === PACING)]
  },
  {
    name: 'reconnect',
    steps: [reconnect('test:reconnect (the rest)', file => file !== PACING)]
  },
  // both compose files run as the project "test": one after the other
  { name: 'docker', steps: [npm('test:agent'), npm('test:client')] },
  { name: 'legacy-runtime', steps: [npm('test:legacy-runtime')] },
  // one domain on one broker: one after the other
  {
    name: 'broker',
    steps: [
      npm('test:persistor'),
      npm('test:lifecycle'),
      npm('test:production')
    ]
  }
]

const args = process.argv.slice(2)
const verbose = args.includes('--verbose')
const asked = args.filter(arg => !arg.startsWith('--'))
const unknown = [
  ...args.filter(arg => arg.startsWith('--') && arg !== '--verbose'),
  ...asked.filter(name => !LANES.some(lane => lane.name === name))
]
if (unknown.length > 0) {
  console.error(
    `Unknown: ${unknown.join(', ')}\nLanes: ${LANES.map(lane => lane.name).join(', ')}\nOptions: --verbose`
  )
  process.exit(1)
}
const lanes = LANES.filter(
  lane => asked.length === 0 || asked.includes(lane.name)
)

const color = process.stdout.isTTY
const paint = (code, text) => (color ? `\u001b[${code}m${text}\u001b[0m` : text)
const green = text => paint(32, text)
const red = text => paint(31, text)
const dim = text => paint(90, text)

function took (ms) {
  const seconds = Math.round(ms / 1000)
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`
}

// what mocha counted, summed over every run of a step
function counted (output) {
  const text = output.replace(/\u001b\[[0-9;]*m/g, '')
  return ['passing', 'failing', 'pending']
    .map(word => {
      const found = [...text.matchAll(new RegExp(`^\\s*(\\d+) ${word}\\b`, 'gm'))]
      const sum = found.reduce((n, match) => n + Number(match[1]), 0)
      return sum > 0 ? `${sum} ${word}` : ''
    })
    .filter(Boolean)
    .join(', ')
}

// a step's processes are a group of their own, so that a signal reaches
// all of them: the shell, npm, mocha, a test script and its cleanup
const running = new Set()
let interrupted = false
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    interrupted = true
    for (const child of running) {
      try {
        process.kill(-child.pid, signal)
      } catch (err) {
        // gone already
      }
    }
  })
}

function run ({ name, command }) {
  return new Promise(resolve => {
    const began = Date.now()
    const chunks = []
    const child = spawn(command, {
      cwd: root,
      shell: true,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    running.add(child)
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.stderr.on('data', chunk => chunks.push(chunk))
    const done = code => {
      if (!running.delete(child)) return
      const output = Buffer.concat(chunks).toString()
      resolve({ name, ok: code === 0, ms: Date.now() - began, output })
    }
    child.on('error', err => {
      chunks.push(Buffer.from(`${err.stack}\n`))
      done(1)
    })
    child.on('close', done)
  })
}

async function drive (lane) {
  const began = Date.now()
  const steps = []
  for (const step of lane.steps) {
    if (interrupted) break
    const result = await run(step)
    steps.push(result)
    if (!result.ok) break
  }
  const ok = steps.length === lane.steps.length && steps.every(step => step.ok)
  // a lane is told in one piece, whatever the others are doing
  const lines = [
    `${ok ? green('✔') : red('✖')} ${lane.name.padEnd(18)} ${took(Date.now() - began)}`
  ]
  for (const step of lane.steps) {
    const result = steps.find(x => x.name === step.name)
    lines.push(
      result
        ? `    ${result.ok ? ' ' : red('✖')} ${step.name.padEnd(28)} ${took(result.ms).padEnd(8)} ${counted(result.output)}`
        : dim(`      ${step.name.padEnd(28)} not run`)
    )
  }
  for (const result of steps) {
    if (result.ok && !verbose) continue
    lines.push(
      dim(`──── ${lane.name} › ${result.name} ────`),
      result.output.trimEnd(),
      dim('────')
    )
  }
  console.log(lines.join('\n'))
  return { name: lane.name, ok }
}

async function main () {
  const began = Date.now()
  console.log(
    `Running ${lanes.length} lane(s) side by side: ${lanes.map(lane => lane.name).join(', ')}\n`
  )
  const results = await Promise.all(lanes.map(drive))
  const failed = results.filter(lane => !lane.ok).map(lane => lane.name)
  console.log(
    failed.length === 0
      ? `\n${green(`${results.length} lane(s) passed`)} in ${took(Date.now() - began)}`
      : `\n${red(`${failed.length} of ${results.length} lane(s) failed`)} in ${took(Date.now() - began)}: ${failed.join(', ')}`
  )
  process.exit(failed.length === 0 ? 0 : 1)
}

main()
