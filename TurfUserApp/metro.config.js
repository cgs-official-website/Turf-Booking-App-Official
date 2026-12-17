const os = require('os');
const path = require('path');
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
const { FileStore } = require('metro-cache');

/**
 * Metro configuration for TurfUserApp (runs on port 8081, isolated from TurfVendorApp)
 * https://reactnative.dev/docs/metro
 *
 * @type {import('metro-config').MetroConfig}
 */
const config = {
  projectRoot: __dirname,
  watchFolders: [],
  server: {
    port: 8081,
  },
  cacheStores: [
    new FileStore({
      root: path.join(os.tmpdir(), 'metro-cache-turf-user'),
    }),
  ],
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
