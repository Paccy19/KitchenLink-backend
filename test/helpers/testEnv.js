// Preloaded into every test file's process by `npm test` (node --test
// --require ./test/helpers/testEnv.js). With NODE_ENV=test the config never
// loads the developer's .env, so local runs see the same settings as CI,
// which has no .env: code defaults plus what the tests pin themselves.
process.env.NODE_ENV = 'test';
