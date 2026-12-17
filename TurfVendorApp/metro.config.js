const os = require('os');
const path = require('path');
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
const { FileStore } = require('metro-cache');

/**
 * Metro configuration for TurfVendorApp (runs on port 8082, isolated from TurfUserApp)
 * https://reactnative.dev/docs/metro
 *
 * @type {import('metro-config').MetroConfig}
 */
const config = {
  projectRoot: __dirname,
  watchFolders: [],
  server: {
    port: 8082,
  },
  cacheStores: [
    new FileStore({
      root: path.join(os.tmpdir(), 'metro-cache-turf-vendor'),
    }),
  ],
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
