'use strict'

/**
 * The list of functions a registration publishes (`include`) or keeps
 * (`exclude`) - what both adapters make of it.
 *
 * A name stands for the static and the member function of that name alike.
 * `@nosideeffects` stands for every function the class declares free of
 * side effects, by its documentation or by `meta`.
 *
 * What the protocol adds to a class is listed without its names:
 * - `@create` stands for making instances by request (`__createShared__`
 *   and `__createIsolated__`), `@createShared` and `@createIsolated` for
 *   the one kind alone, `@delete` for deleting them (`__delete__`). Under
 *   `include` a class has none of this unless the list says so.
 * - The fan-outs (`__callAll__`, `__callMatching__`) call the member
 *   functions a class publishes and nothing else: under `include` they
 *   come with the first of those, unnamed.
 *
 * The protocol's names are taken as well, each for itself. None of them is
 * free of side effects: `@nosideeffects` stands for none.
 */

/** Stands for every function a class declares free of side effects */
const NOSIDEEFFECTS = '@nosideeffects'

/** What stands for the functions that make and delete instances by request */
const STANDS_FOR = {
  '@create': ['__createShared__', '__createIsolated__'],
  '@createShared': ['__createShared__'],
  '@createIsolated': ['__createIsolated__'],
  '@delete': ['__delete__']
}

/** The functions that call a member function on many instances at once */
const FAN_OUTS = ['__callAll__', '__callMatching__']

/**
 * The protocol's own functions of a class: an adapter adds them to every
 * registered class, and a list publishes of them what it lets through
 */
const PROTOCOL = [
  '__createIsolated__',
  '__createShared__',
  '__callAll__',
  '__callMatching__',
  '__delete__'
]

/**
 * The list a registration gives, checked. A registration takes one of the
 * two, each a list of names: both at once, and anything else, fail it - a
 * list that is misread would publish or hide by accident.
 *
 * @param {Object} options the registration's options
 * @param {String[]} [options.include] the functions to publish
 * @param {String[]} [options.exclude] the functions to keep
 * @param {String} what what is registered, for the error
 * @returns {{ option: String, names: Set<String> } | null} null without a list
 */
function of ({ include, exclude }, what) {
  const given = value => value !== undefined && value !== null
  if (given(include) && given(exclude)) {
    throw new Error(
      `Cannot register ${what}: \`include\` and \`exclude\` are both given, a registration takes one of them`
    )
  }
  if (!given(include) && !given(exclude)) return null
  const option = given(include) ? 'include' : 'exclude'
  const names = given(include) ? include : exclude
  if (
    !Array.isArray(names) ||
    names.some(name => typeof name !== 'string' || name === '')
  ) {
    throw new Error(
      `Cannot register ${what}: \`${option}\` takes a list of function names, received ${JSON.stringify(names)}`
    )
  }
  return { option, names: new Set(names) }
}

/**
 * What a list publishes of a class's functions and their meta data. A name
 * the class has no function for fails the registration: a misspelt name
 * must neither publish nor hide.
 *
 * @param {{ option: String, names: Set<String> }} list the checked list
 * @param {Object} functions what the class would publish without a list
 * @param {String[]} functions.staticFunctions
 * @param {String[]} functions.memberFunctions
 * @param {Object | null} functions.meta
 * @param {String} what what is registered, for the error
 * @returns {{ staticFunctions: String[], memberFunctions: String[], meta: Object | null }}
 */
function publish (list, { staticFunctions, memberFunctions, meta }, what) {
  const has = new Set([...staticFunctions, ...memberFunctions])
  // the functions the list names, `@create`, `@delete` and the like read out
  const names = new Set()
  for (const name of list.names) {
    const stands = Object.prototype.hasOwnProperty.call(STANDS_FOR, name)
    const meant = stands ? STANDS_FOR[name] : [name]
    if (name !== NOSIDEEFFECTS && !meant.every(f => has.has(f))) {
      throw new Error(
        stands
          ? `Cannot register ${what}: \`${list.option}\` names ${JSON.stringify(name)}, but no request makes or deletes what is registered here (it has no ${meant.join(', ')})`
          : `Cannot register ${what}: \`${list.option}\` names ${JSON.stringify(name)}, which is no function it has to publish`
      )
    }
    for (const f of meant) names.add(f)
  }
  // the protocol's own functions answer by the protocol, never by a
  // declaration (section 16.3, META-3): `@nosideeffects` stands for none
  const declared = name =>
    !PROTOCOL.includes(name) &&
    !!meta &&
    Object.prototype.hasOwnProperty.call(meta, name) &&
    meta[name].nosideeffects === true
  const listed = name =>
    names.has(name) || (names.has(NOSIDEEFFECTS) && declared(name))
  // a fan-out reaches the member functions the class publishes and nothing
  // else: an `include` list need not name it, it comes with the first one
  const fansOut =
    list.option === 'include' && memberFunctions.some(listed)
  const published =
    list.option === 'include'
      ? name => listed(name) || (fansOut && FAN_OUTS.includes(name))
      : name => !listed(name)
  const offered = name => has.has(name) && published(name)
  // the constructor's documentation travels as `__createShared__` (protocol,
  // section 16.3): it is published while a request can construct at all
  const constructs = offered('__createShared__') || offered('__createIsolated__')
  return {
    staticFunctions: staticFunctions.filter(published),
    memberFunctions: memberFunctions.filter(published),
    // a function that is not published keeps its documentation inside
    meta:
      meta &&
      Object.fromEntries(
        Object.entries(meta).filter(([name]) =>
          name === '__createShared__' ? constructs : offered(name)
        )
      )
  }
}

module.exports = { NOSIDEEFFECTS, STANDS_FOR, FAN_OUTS, PROTOCOL, of, publish }
