import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';

const db = new Database(workerData);
db.defaultSafeIntegers(true);

parentPort.on('message', ({ id, sql, params }) => {
  try {
    const statement = db.prepare(sql);
    const bindings = Object.fromEntries(params.map((value, index) => [index + 1, value]));
    let rows = [];
    if (statement.reader) {
      rows = statement.all(bindings);
    } else {
      statement.run(bindings);
    }
    parentPort.postMessage({ id, rows });
  } catch (error) {
    parentPort.postMessage({ id, error: { message: error.message, code: error.code } });
  }
});

parentPort.postMessage({ ready: true });
