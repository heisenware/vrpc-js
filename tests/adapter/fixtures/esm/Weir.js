'use strict'

// registered by path from an ES module
class Weir {
  /**
   * The water level above the weir
   * @returns {number} metres
   */
  level () {
    return 1.2
  }
}

module.exports = Weir
