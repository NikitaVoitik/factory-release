import { createCoordinatorServer } from "./coordinator-server.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";

const databasePath = process.env.FACTORY_DATABASE_PATH ?? "factory.sqlite";

const host = process.env.FACTORY_HOST ?? "127.0.0.1";

const port = Number(process.env.FACTORY_PORT ?? "3210");

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("FACTORY_PORT must be an integer from 1 through 65535");
}

const database = openFactoryDatabase(databasePath);

const server = createCoordinatorServer(new TaskStore(database));

server.listen(port, host, () => {
  process.stdout.write(`Factory coordinator listening at http://${host}:${port}\n`);
});
