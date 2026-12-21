import { createCineVaultServer } from "../backend/dist/app.js";

const instance = createCineVaultServer({
  dbPath: process.env.DATABASE_PATH || "/tmp/cinevault.db",
});

export default instance.app;
