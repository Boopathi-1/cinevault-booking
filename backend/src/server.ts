import { createCineVaultServer } from "./app.js";

const port = Number(process.env.PORT || 4000);
const instance = createCineVaultServer();

instance.server.listen(port, () => {
  console.log(`CineVault Booking Server listening on http://127.0.0.1:${port}`);
});
