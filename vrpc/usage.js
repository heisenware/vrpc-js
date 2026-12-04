'use strict'

/**
 * What a caller got wrong, said before anything travels.
 *
 * The functions of VRPC take their arguments as one object. A caller who
 * passes them one by one - `create('Thermo', 'kitchen')` - hands over a
 * string, of which nothing is read: the call went on with `undefined` and
 * ended in a timeout that named it. And an option nobody reads -
 * `brokerUrl` for `broker` - was ignored in silence, the default took its
 * place, and the program talked to the public broker. Here an argument of
 * the wrong shape is refused in words that show the right one, and an
 * option nobody reads is named.
 *
 * Browser-safe.
 *
 * @private
 */

// what a value is, in a message
function kindOf (value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  if (typeof value === 'string') {
    const shown = value.length > 40 ? `${value.slice(0, 40)}...` : value
    return `the string ${JSON.stringify(shown)}`
  }
  if (typeof value === 'function') return 'a function'
  if (typeof value === 'object') return 'an object'
  return `the ${typeof value} ${String(value)}`
}

function isOptions (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Refuses an options argument that is no object.
 *
 * @param {String} shape How the call is written, e.g.
 * `create({ agent, className, instance, args })`
 * @param {Any} value What the caller passed (undefined: nothing, which is fine)
 */
function expectOptions (shape, value) {
  if (value === undefined || isOptions(value)) return
  throw new TypeError(
    `The arguments are passed as one object, ${shape}: got ${kindOf(value)}`
  )
}

/**
 * Refuses a name that is no string.
 *
 * @param {String} shape How the call is written
 * @param {String} what What the value names, e.g. `the instance's name`
 * @param {Any} value
 */
function expectName (shape, what, value) {
  if (typeof value === 'string' && value !== '') return
  throw new TypeError(
    `${what} comes first and is a string, ${shape}: got ${
      value === undefined ? 'nothing' : value === '' ? 'an empty string' : kindOf(value)
    }`
  )
}

/**
 * Refuses arguments that are no array: a string would be spread into its
 * characters.
 */
function expectArgs (shape, value) {
  if (Array.isArray(value)) return
  throw new TypeError(
    `"args" lists the arguments in an array, ${shape}: got ${kindOf(value)}`
  )
}

// the edits that turn one word into another
function distance (a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let before = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]
      row[j] = Math.min(
        row[j] + 1,
        row[j - 1] + 1,
        before + (a[i - 1] === b[j - 1] ? 0 : 1)
      )
      before = above
    }
  }
  return row[b.length]
}

// the known name a caller most likely meant, if any
function closest (key, known) {
  const low = key.toLowerCase()
  let best = null
  let bestDistance = Infinity
  for (const name of known) {
    const other = name.toLowerCase()
    if (other === low) return name
    // `brokerUrl` for `broker`, `class` for `className`
    const within =
      Math.min(low.length, other.length) >= 3 &&
      (low.startsWith(other) || other.startsWith(low))
    const d = within ? 0.5 : distance(low, other)
    if (d < bestDistance) {
      best = name
      bestDistance = d
    }
  }
  return bestDistance <= 2 ? best : null
}

/**
 * Names the options nobody reads, once each.
 *
 * @param {Object} log A logger with `warn`
 * @param {String} name Whose options they are, e.g. `VrpcClient` or `create`
 * @param {Any} options What the caller passed
 * @param {Array.<String>} known The options that are read
 * @param {Set.<String>} [warned] What was named before (once is enough)
 */
function warnUnknown (log, name, options, known, warned) {
  if (!isOptions(options) || !log || typeof log.warn !== 'function') return
  for (const key of Object.keys(options)) {
    if (known.includes(key)) continue
    const id = `${name}.${key}`
    if (warned) {
      if (warned.has(id)) continue
      warned.add(id)
    }
    const meant = closest(key, known)
    log.warn(
      `${name}: the option "${key}" is not known and has no effect${
        meant ? ` - did you mean "${meant}"?` : ''
      } (known: ${known.join(', ')})`
    )
  }
}

/**
 * A list of names for a message, cut after a few.
 */
function listed (names, max = 8) {
  const all = Array.from(names)
  if (all.length === 0) return 'none'
  const shown = all.slice(0, max).join(', ')
  return all.length > max ? `${shown}, ... (${all.length})` : shown
}

module.exports = {
  expectOptions,
  expectName,
  expectArgs,
  warnUnknown,
  listed
}
