'use strict'

const EventEmitter = require('events')

// An oven with what a baker does at it and what a fitter does to it. Which
// of the two an agent offers is its registration's to say: the class is
// the same in the bakery and in the workshop.
class Oven extends EventEmitter {
  /**
   * Builds an oven
   */
  constructor () {
    super()
    this._target = 20
    this._limit = 300
  }

  /**
   * The temperature it is heating to
   *
   * @nosideeffects
   * @returns {number} degrees Celsius
   */
  temperature () {
    return this._target
  }

  /**
   * The highest temperature it heats to
   *
   * @nosideeffects
   * @returns {number} degrees Celsius
   */
  limit () {
    return this._limit
  }

  /**
   * Heats to a temperature, as far as the limit lets it
   *
   * @param {number} celsius the target
   * @returns {number} the target taken
   */
  heat (celsius) {
    this._target = Math.min(celsius, this._limit)
    return this._target
  }

  /**
   * Sets the highest temperature it will heat to
   *
   * @param {number} celsius the limit
   * @returns {number} the limit taken
   */
  configure (celsius) {
    this._limit = celsius
    return this._limit
  }

  /**
   * What this oven is doing - the bakery has a state of its own below
   */
  state () {
    return 'idle'
  }

  /**
   * What the bakery's ovens are doing
   */
  static state () {
    return 'open'
  }

  /**
   * The models there are
   *
   * @nosideeffects
   * @returns {string[]} their names
   */
  static models () {
    return ['deck', 'rack']
  }

  /**
   * Forgets what every oven was set to
   */
  static reset () {
    return 'reset'
  }
}

module.exports = { Oven }
