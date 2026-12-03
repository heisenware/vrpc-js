'use strict'

// A dial some of whose functions are on their way out
class Dial {
  /**
   * Makes a dial
   *
   * @deprecated Ask Dial.forChannel for one instead
   * @param {number} channel the input it reads
   */
  constructor (channel) {
    this._channel = channel
  }

  /**
   * The latest reading
   *
   * @returns {number} the value
   */
  read () {
    return 0
  }

  /**
   * The latest reading, as it was named before
   *
   * @deprecated Use read instead, it
   * answers the same.
   * @returns {number} the value
   */
  readValue () {
    return this.read()
  }

  /**
   * Does what nobody needs any more
   *
   * @deprecated
   */
  legacy () {}

  /**
   * The dial of a channel
   *
   * @param {number} channel the input
   * @returns {Dial} its dial
   */
  static forChannel (channel) {
    return new Dial(channel)
  }

  /**
   * Every channel, the old way
   *
   * @deprecated Use forChannel per channel
   * @returns {number[]} the channels
   */
  static channels () {
    return []
  }
}

module.exports = { Dial }
