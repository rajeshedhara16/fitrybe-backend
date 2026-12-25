const http = require('http');
const app = require('./app');
const env = require('./config/env');
const { initSocketServer } = require('./sockets');
const { startSweeper } = require('./services/cliqueExpiry');
const { startOfficialChallenges } = require('./services/challenges');

const httpServer = http.createServer(app);
initSocketServer(httpServer);
// Ends Clique sessions nobody finished, and clears lobbies that never started.
startSweeper();
// Publishes each month's official challenges.
startOfficialChallenges();

httpServer.listen(env.port, '0.0.0.0', () => {
  console.log(`Fitrybe backend listening on http://0.0.0.0:${env.port} [${env.nodeEnv}]`);
});
