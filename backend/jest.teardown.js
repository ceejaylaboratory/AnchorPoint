/**
 * Global Jest teardown: stop the testcontainers started by jest.setup.js.
 *
 * Deliberately does not truncate DATABASE_URL. Containers and CI service
 * databases are thrown away anyway, and outside CI that URL may well point at a
 * developer's own database.
 */
module.exports = async () => {
  for (const container of [global.__PG_CONTAINER__, global.__REDIS_CONTAINER__]) {
    if (!container) continue;
    try {
      await container.stop();
    } catch (err) {
      console.error('Failed to stop testcontainer:', err);
    }
  }
};
