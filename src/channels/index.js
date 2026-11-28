const email = require('./email');
const telegram = require('./telegram');
const vk = require('./vk');

const channels = { email, telegram, vk };

module.exports = {
  channels,
  CHANNEL_IDS: Object.keys(channels),
  getChannel(id) {
    return channels[id];
  },
};
