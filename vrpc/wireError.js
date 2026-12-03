'use strict'

/**
 * An error as it travels (docs/spec/protocol.md, MSG-7): `{ message, cause? }`,
 * whatever a function threw or its promise rejected with.
 *
 * - An Error travels as its message, with its cause when it has one, and so
 *   does every other object that carries a message: a string that is not
 *   empty, or a number.
 * - A string travels as it is, every other value that is no object as
 *   `String()` has it.
 * - An object without a message travels as `String()` has it, too, when that
 *   says anything: a `toString()` of its own, a kind (`[object Map]`).
 * - An object `String()` knows nothing of but `[object Object]` travels as
 *   its own enumerable fields, in compact JSON one level deep: a nested
 *   object lends its message when it has one and is named otherwise
 *   (`"[Object]"`, `"[Array]"`), never opened. A string among the fields is
 *   cut at FIELD_MAX characters, the whole text at TEXT_MAX.
 *
 * Reading what was thrown never throws, whatever it is: a circular object,
 * a BigInt, a getter that throws. The answer leaves in every case.
 *
 * @private
 */

// the longest text the fields of an object make, and the longest string
// among them
const TEXT_MAX = 300
const FIELD_MAX = 100

/**
 * @param {*} thrown what a function threw, or its promise rejected with
 * @returns {Object} `{ message, cause? }`
 */
function wireError (thrown) {
  try {
    if (thrown === null || typeof thrown !== 'object') {
      return { message: String(thrown) }
    }
    if (isError(thrown) || says(read(thrown, 'message'))) {
      const e = { message: String(thrown.message) }
      const cause = read(thrown, 'cause')
      if (cause !== undefined) e.cause = cause
      return e
    }
    return { message: ownText(thrown) || fieldsOf(thrown) }
  } catch (err) {
    return { message: 'The thrown value cannot be read' }
  }
}

// an Error of this realm or of another (a frame, a vm context)
function isError (object) {
  return (
    object instanceof Error ||
    Object.prototype.toString.call(object) === '[object Error]'
  )
}

// a field of an object that may refuse to be read
function read (object, key) {
  try {
    return object[key]
  } catch (err) {
    return undefined
  }
}

// whether a message says anything
function says (message) {
  return (
    (typeof message === 'string' && message !== '') ||
    typeof message === 'number'
  )
}

// What `String()` has of an object, as it always travelled - or nothing,
// when that is the `[object Object]` of an object that has no word of its
// own, alone or among an array's elements.
function ownText (object) {
  try {
    const text = String(object)
    return text.includes('[object Object]') ? '' : text
  } catch (err) {
    return ''
  }
}

function fieldsOf (object) {
  const isArray = Array.isArray(object)
  const parts = []
  let length = 2
  for (const key of Object.keys(object)) {
    // the text is full: what follows would be cut
    if (length > TEXT_MAX) break
    let value
    try {
      value = jsonOf(object[key])
    } catch (err) {
      value = '"[Unreadable]"'
    }
    // what JSON leaves out of an object is left out here
    if (value === undefined) {
      if (!isArray) continue
      value = 'null'
    }
    const part = isArray
      ? value
      : `${JSON.stringify(cut(key, FIELD_MAX))}:${value}`
    parts.push(part)
    length += part.length + 1
  }
  const text = isArray ? `[${parts.join(',')}]` : `{${parts.join(',')}}`
  return cut(text, TEXT_MAX)
}

// one field as JSON, or undefined for what JSON does not carry
function jsonOf (value) {
  switch (typeof value) {
    case 'string':
      return JSON.stringify(cut(value, FIELD_MAX))
    case 'number':
    case 'boolean':
      return JSON.stringify(value)
    case 'bigint':
      return String(value)
    case 'object': {
      if (value === null) return 'null'
      if (Array.isArray(value)) return '"[Array]"'
      const message = value.message
      return JSON.stringify(
        says(message) ? cut(String(message), FIELD_MAX) : '[Object]'
      )
    }
    default:
      return undefined
  }
}

function cut (text, max) {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text
}

module.exports = wireError
